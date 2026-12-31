// Dev-only gallery: every kit primitive, dark and light side by side. The shell unit wires a route to it.
import React, {useState} from 'react';
import {
    Alert, AreaChart, Autosuggest, Badge, BarChart, Box, Button, ButtonDropdown, Checkbox, CodeEditor, CodeEditorProps, CollectionPreferences,
    CollectionPreferencesProps, ColumnLayout, Container, ContentLayout, CopyToClipboard, DatePicker, DateRangePicker,
    DateRangePickerProps, ExpandableSection, Flashbar, Form, FormField, Grid, Header, Icon, ICONS, IconName, Input,
    KeyValuePairs, LineChart, Link, Modal, Multiselect, Pagination, PieChart, Popover, ProgressBar, PropertyFilter,
    PropertyFilterProps, RadioGroup, SegmentedControl, Select, SelectProps, SpaceBetween, Spinner, StatusIndicator, Table,
    TagEditor, TagEditorProps, Tabs, Textarea, TextContent, TextFilter, Tiles, TimeInput, toast, Toasts, Toggle, useCollection
} from './index';

interface Desktop {id: string; name: string; owner: string; state: 'READY' | 'STOPPED' | 'ERROR' | 'STARTING'; cost: number}
const DESKTOPS: Desktop[] = Array.from({length: 23}, (_, index) => ({
    id: `d-${index + 1}`,
    name: `cad-${String(index + 1).padStart(2, '0')}`,
    owner: ['kim', 'ana', 'lee', 'sam'][index % 4],
    state: (['READY', 'STOPPED', 'ERROR', 'STARTING'] as const)[index % 4],
    cost: Math.round((index * 37) % 211 + 12)
}));
const STATE_TONE = {READY: 'success', STOPPED: 'stopped', ERROR: 'error', STARTING: 'in-progress'} as const;
const OPTIONS: SelectProps.Option[] = [
    {label: 'g6e.xlarge', value: 'g6e.xlarge', description: '4 vCPU, 32 GiB, L40S'},
    {label: 'm8i.2xlarge', value: 'm8i.2xlarge', description: '8 vCPU, 32 GiB'},
    {label: 'r8i.4xlarge', value: 'r8i.4xlarge', description: '16 vCPU, 128 GiB'},
    {label: 'p5.48xlarge', value: 'p5.48xlarge', disabled: true, description: 'Not allowed for this project'}
];
const day = (d: number) => new Date(Date.UTC(2026, 11, d, 12));
const DAYS = Array.from({length: 15}, (_, index) => index + 1);
const SPEND = [
    {title: 'HPC jobs', type: 'bar' as const, data: DAYS.map(d => ({x: day(d), y: 300 + ((d * 53) % 140)}))},
    {title: 'Desktops', type: 'bar' as const, data: DAYS.map(d => ({x: day(d), y: 120 + ((d * 29) % 60)}))},
    {title: 'Storage', type: 'bar' as const, data: DAYS.map(d => ({x: day(d), y: 80}))}
];
const fmtDay = (x: Date) => x.toLocaleDateString('en-US', {month: 'short', day: 'numeric', timeZone: 'UTC'});
const money = (y: number) => `$${y.toLocaleString('en-US', {maximumFractionDigits: 0})}`;
const PROPERTIES: PropertyFilterProps.FilteringProperty[] = [
    {key: 'owner', propertyLabel: 'Owner', groupValuesLabel: 'Owners', operators: ['=', '!=']},
    {key: 'state', propertyLabel: 'State', groupValuesLabel: 'States', operators: ['=']}
];

function Section({title, children}: {title: string; children: React.ReactNode}) {
    return <Container header={<Header variant="h2">{title}</Header>}>{children}</Container>;
}

function DesktopTable() {
    const [preferences, setPreferences] = useState<CollectionPreferencesProps.Preferences>({pageSize: 10, visibleContent: ['name', 'owner', 'state', 'cost']});
    const {items, collectionProps, filterProps, paginationProps, filteredItemsCount} = useCollection(DESKTOPS, {
        filtering: {filteringFunction: (item, text) => item.name.includes(text) || item.owner.includes(text)},
        sorting: {},
        pagination: {pageSize: preferences.pageSize},
        selection: {trackBy: 'id'}
    });
    return <Table {...collectionProps} items={items} trackBy="id" selectionType="multi" stickyHeader variant="container"
        visibleColumns={preferences.visibleContent} wrapLines={preferences.wrapLines}
        header={<Header counter={`(${DESKTOPS.length})`} actions={<Button variant="primary" iconName="add-plus">Launch desktop</Button>}>Desktops</Header>}
        filter={<TextFilter {...filterProps} filteringPlaceholder="Find desktops" countText={`${filteredItemsCount} matches`}/>}
        pagination={<Pagination {...paginationProps}/>}
        preferences={<CollectionPreferences preferences={preferences} onConfirm={({detail}) => setPreferences(detail)}
            pageSizePreference={{options: [{value: 10}, {value: 20}, {value: 50}]}} wrapLinesPreference={{}}
            visibleContentPreference={{options: [{label: 'Columns', options: [{id: 'name', label: 'Name', editable: false}, {id: 'owner', label: 'Owner'}, {id: 'state', label: 'State'}, {id: 'cost', label: 'Cost'}]}]}}/>}
        ariaLabels={{itemSelectionLabel: (_, item) => `Select ${item.name}`, allItemsSelectionLabel: () => 'Select all desktops', tableLabel: 'Desktops'}}
        empty={<Box textAlign="center" color="text-body-secondary">No desktops</Box>}
        columnDefinitions={[
            {id: 'name', header: 'Name', cell: item => <Link href={`#/desktops/${item.id}`}>{item.name}</Link>, sortingField: 'name', isRowHeader: true},
            {id: 'owner', header: 'Owner', cell: item => item.owner, sortingField: 'owner'},
            {id: 'state', header: 'State', cell: item => <StatusIndicator type={STATE_TONE[item.state]}>{item.state.toLowerCase()}</StatusIndicator>},
            {id: 'cost', header: 'Month to date', cell: item => money(item.cost), sortingField: 'cost', align: 'end'}
        ]}/>;
}

function Forms() {
    const [name, setName] = useState('cad-workstation');
    const [notes, setNotes] = useState('');
    const [instance, setInstance] = useState<SelectProps.Option | null>(OPTIONS[0]);
    const [projects, setProjects] = useState<readonly SelectProps.Option[]>([{label: 'aero', value: 'aero'}]);
    const [hibernate, setHibernate] = useState(true);
    const [gpu, setGpu] = useState(false);
    const [os, setOs] = useState('linux');
    const [period, setPeriod] = useState('mtd');
    const [range, setRange] = useState<DateRangePickerProps.Value | null>({type: 'relative', key: '7d', amount: 7, unit: 'day'});
    const [date, setDate] = useState('2026-12-15');
    const [time, setTime] = useState('09:00');
    const [tags, setTags] = useState<readonly TagEditorProps.Tag[]>([{key: 'project', value: 'aero', existing: true}]);
    const [queue, setQueue] = useState('');
    return <Form header={<Header variant="h3">Launch desktop</Header>}
        actions={<SpaceBetween direction="horizontal" size="xs"><Button variant="link">Cancel</Button><Button variant="primary">Launch</Button></SpaceBetween>}>
        <ColumnLayout columns={2}>
            <FormField label="Name" description="Lowercase letters, digits and dashes." errorText={/^[a-z0-9-]+$/.test(name) ? undefined : 'Use lowercase letters, digits and dashes.'}>
                <Input value={name} onChange={({detail}) => setName(detail.value)}/>
            </FormField>
            <FormField label="Instance type" constraintText="Limited by the project budget.">
                <Select selectedOption={instance} options={OPTIONS} filteringType="auto" onChange={({detail}) => setInstance(detail.selectedOption)}/>
            </FormField>
            <FormField label="Projects">
                <Multiselect selectedOptions={projects} options={[{label: 'aero', value: 'aero'}, {label: 'plasma', value: 'plasma'}, {label: 'magnets', value: 'magnets'}]}
                    placeholder="Choose projects" onChange={({detail}) => setProjects(detail.selectedOptions)}/>
            </FormField>
            <FormField label="Queue" warningText={queue === 'high' ? 'High priority queues bill at 2x.' : undefined}>
                <Autosuggest value={queue} options={[{value: 'normal'}, {value: 'high'}, {value: 'gpu'}]} placeholder="Type a queue" onChange={({detail}) => setQueue(detail.value)}/>
            </FormField>
            <FormField label="Notes" stretch>
                <Textarea value={notes} placeholder="What is this desktop for?" onChange={({detail}) => setNotes(detail.value)}/>
            </FormField>
            <SpaceBetween size="s">
                <Toggle checked={hibernate} onChange={({detail}) => setHibernate(detail.checked)} description="Keeps memory on stop.">Hibernate on stop</Toggle>
                <Checkbox checked={gpu} onChange={({detail}) => setGpu(detail.checked)}>Needs a GPU</Checkbox>
                <Checkbox checked={false} indeterminate>Partly selected</Checkbox>
                <Checkbox checked disabled>Disabled</Checkbox>
            </SpaceBetween>
            <FormField label="Operating system">
                <RadioGroup value={os} onChange={({detail}) => setOs(detail.value)} items={[{value: 'linux', label: 'Linux'}, {value: 'windows', label: 'Windows', description: 'Licence billed hourly'}]}/>
            </FormField>
            <FormField label="Period">
                <SegmentedControl selectedId={period} label="Period" onChange={({detail}) => setPeriod(detail.selectedId)}
                    options={[{id: 'mtd', text: 'Month to date'}, {id: '30d', text: '30 days'}, {id: 'custom', text: 'Custom', iconName: 'calendar' as IconName}]}/>
            </FormField>
            <FormField label="Date range">
                <DateRangePicker value={range} onChange={({detail}) => setRange(detail.value)}
                    relativeOptions={[{key: '7d', amount: 7, unit: 'day', type: 'relative'}, {key: '30d', amount: 30, unit: 'day', type: 'relative'}]}/>
            </FormField>
            <SpaceBetween direction="horizontal" size="s">
                <FormField label="Start date"><DatePicker value={date} onChange={({detail}) => setDate(detail.value)}/></FormField>
                <FormField label="Start time"><TimeInput value={time} format="hh:mm" onChange={({detail}) => setTime(detail.value)}/></FormField>
            </SpaceBetween>
        </ColumnLayout>
        <FormField label="Storage tier" stretch>
            <Tiles value="ssd" columns={3} onChange={() => {}} items={[{value: 'ssd', label: 'SSD', description: 'Fast, billed per GiB'}, {value: 'hdd', label: 'Throughput HDD'}, {value: 'scratch', label: 'Scratch', description: 'Purged after 30 days'}]}/>
        </FormField>
        <FormField label="Tags" stretch>
            <TagEditor tags={tags} onChange={({detail}) => setTags(detail.tags)} tagLimit={5}/>
        </FormField>
    </Form>;
}

function Overlays() {
    const [modal, setModal] = useState(false);
    const [tab, setTab] = useState('details');
    return <SpaceBetween size="m">
        <SpaceBetween direction="horizontal" size="xs">
            <Button onClick={() => setModal(true)}>Open modal</Button>
            <ButtonDropdown onItemClick={({detail}) => toast.info(`Chose ${detail.id}`)} items={[
                {id: 'start', text: 'Start', iconName: 'play' as IconName},
                {id: 'stop', text: 'Stop', disabled: true, disabledReason: 'Already stopped'},
                {text: 'Danger', items: [{id: 'terminate', text: 'Terminate'}]},
                {id: 'docs', text: 'Documentation', href: 'https://example.invalid', external: true}
            ]}>Actions</ButtonDropdown>
            <ButtonDropdown variant="icon" ariaLabel="More actions" items={[{id: 'copy', text: 'Copy ID'}]}/>
            <Popover header="Billed through" content="Cost Explorer data lands about a day behind. Later days are estimates.">
                What does billed through mean?
            </Popover>
        </SpaceBetween>
        <Tabs activeTabId={tab} onChange={({detail}) => setTab(detail.activeTabId)} ariaLabel="Desktop" tabs={[
            {id: 'details', label: 'Details', content: <KeyValuePairs columns={3} items={[
                {label: 'Instance', value: <Box variant="code">g6e.xlarge</Box>},
                {label: 'Private IP', value: <CopyToClipboard variant="inline" textToCopy="10.7.4.21" copySuccessText="IP copied" copyErrorText="Copy failed"/>},
                {label: 'State', value: <StatusIndicator type="success">ready</StatusIndicator>}
            ]}/>},
            {id: 'sessions', label: 'Sessions', content: 'No sessions in the last 30 days.'},
            {id: 'disabled', label: 'Logs', disabled: true, content: null}
        ]}/>
        <ExpandableSection headerText="View daily values" variant="container">Daily values go here.</ExpandableSection>
        <Modal visible={modal} onDismiss={() => setModal(false)} header="Stop desktop" size="small"
            footer={<SpaceBetween direction="horizontal" size="xs"><Button variant="link" onClick={() => setModal(false)}>Cancel</Button><Button variant="primary" onClick={() => setModal(false)}>Stop</Button></SpaceBetween>}>
            Stopping cad-04 ends the session. Unsaved work is lost.
        </Modal>
    </SpaceBetween>;
}

function Charts() {
    return <Grid gridDefinition={[{colspan: {default: 12, m: 8}}, {colspan: {default: 12, m: 4}}, {colspan: {default: 12, m: 6}}, {colspan: {default: 12, m: 6}}]}>
        <BarChart series={SPEND} stackedBars height={240} xTickFormatter={fmtDay} yTickFormatter={money} billedThrough={day(12)}
            ariaLabel="Daily spend by service" xTitle="Day" yTitle="Spend" onItemClick={({detail}) => toast.info(`Drill into ${fmtDay(detail.x as Date)}`)}/>
        <PieChart variant="donut" size="medium" innerMetricValue="$9,410" innerMetricDescription="storage this month" ariaLabel="Storage by tier"
            data={[{title: 'SSD', value: 5200}, {title: 'Backups', value: 2100}, {title: 'Scratch', value: 1410}, {title: 'HDD', value: 700}]} segmentDescription={(datum, sum) => `${money(datum.value)}, ${Math.round(datum.value / sum * 100)}%`}/>
        <LineChart series={[{title: 'This month', type: 'line', data: DAYS.map(d => ({x: day(d), y: d * 400}))}, {title: 'Last month', type: 'line', data: DAYS.map(d => ({x: day(d), y: d * 340 + 200}))}]}
            height={200} xTickFormatter={fmtDay} yTickFormatter={money} ariaLabel="Budget burn" billedThrough={day(12)}/>
        <AreaChart series={[{title: 'Running jobs', type: 'area', data: DAYS.map(d => ({x: day(d), y: 20 + ((d * 17) % 30)}))}]}
            height={200} xTickFormatter={fmtDay} ariaLabel="Running jobs"/>
    </Grid>;
}

function Feedback() {
    return <SpaceBetween size="m">
        <Flashbar items={[
            {type: 'success', header: 'Desktop launched', content: 'cad-04 is starting.', dismissible: true, onDismiss: () => {}},
            {type: 'info', loading: true, content: 'Preparing your download. This can take several minutes.'}
        ]}/>
        <Alert type="warning" header="Maintenance at 22:00 UTC">Desktops stay up; the portal is read-only for 20 minutes.</Alert>
        <Alert type="error" action={<Button>Retry</Button>}>Could not load queues.</Alert>
        <SpaceBetween direction="horizontal" size="m">
            {(['success', 'error', 'warning', 'info', 'stopped', 'pending', 'in-progress', 'loading'] as const).map(type =>
                <StatusIndicator key={type} type={type}>{type}</StatusIndicator>)}
        </SpaceBetween>
        <SpaceBetween direction="horizontal" size="xs">
            <Badge>default</Badge><Badge color="green">ok</Badge><Badge color="red">failed</Badge><Badge color="blue">info</Badge><Badge color="grey">idle</Badge>
            <Spinner/><Spinner size="large" ariaLabel="Loading jobs"/>
        </SpaceBetween>
        <ColumnLayout columns={2}>
            <ProgressBar value={62} label="Upload results.tar" additionalInfo="1.2 GB of 1.9 GB"/>
            <ProgressBar status="error" label="Upload failed" resultText="The connection closed." resultButtonText="Retry"/>
        </ColumnLayout>
        <SpaceBetween direction="horizontal" size="xs">
            <Button onClick={() => toast.success('Saved')}>Success toast</Button>
            <Button onClick={() => toast.warn('You do not have access to notes.txt')}>Warning toast</Button>
            <Button onClick={() => toast.error('Upload failed')}>Error toast</Button>
        </SpaceBetween>
    </SpaceBetween>;
}

function Buttons() {
    return <SpaceBetween size="m">
        <SpaceBetween direction="horizontal" size="xs">
            <Button variant="primary">Primary</Button>
            <Button>Normal</Button>
            <Button iconName="refresh" ariaLabel="Refresh"/>
            <Button loading loadingText="Saving">Save</Button>
            <Button disabled>Disabled</Button>
            <Button disabledReason="Stop the desktop first">Resize</Button>
            <Button variant="link">Link button</Button>
            <Button variant="icon" iconName="settings" ariaLabel="Settings"/>
            <Button href="#/" iconName="external" iconAlign="right">Anchor</Button>
        </SpaceBetween>
        <Box>Inline <Link href="#/">link</Link>, an <Link external href="https://example.invalid">external link</Link>,
            a <Link onFollow={() => toast.info('Followed')}>button link</Link> and <Button variant="inline-link">inline action</Button>.</Box>
        <SpaceBetween direction="horizontal" size="s">
            <CopyToClipboard textToCopy="i-0abc123" copySuccessText="ID copied" copyErrorText="Copy failed" copyButtonText="Copy ID"/>
            <CopyToClipboard variant="icon" textToCopy="i-0abc123" copySuccessText="ID copied" copyErrorText="Copy failed" copyButtonAriaLabel="Copy ID"/>
        </SpaceBetween>
    </SpaceBetween>;
}

function Typography() {
    return <SpaceBetween size="s">
        <Box variant="h1">Costs</Box>
        <Box variant="awsui-value-large">$48,213</Box>
        <Box variant="awsui-key-label">Month to date</Box>
        <Box color="text-body-secondary">Secondary text for context and descriptions.</Box>
        <Box variant="small">Small print</Box>
        <TextContent><p>Prose uses <strong>native tags</strong> and <code>inline code</code>.</p><ul><li>One</li><li>Two</li></ul></TextContent>
    </SpaceBetween>;
}

function Icons() {
    return <div className="ui-gallery__icons">
        {(Object.keys(ICONS) as IconName[]).map(name => <span key={name} className="ui-gallery__icon" title={name}><Icon name={name}/><Box variant="small">{name}</Box></span>)}
    </div>;
}

function Collection() {
    const [page, setPage] = useState(3);
    const [query, setQuery] = useState<PropertyFilterProps.Query>({tokens: [{propertyKey: 'owner', operator: '=', value: 'kim'}], operation: 'and'});
    return <SpaceBetween size="m">
        <DesktopTable/>
        <PropertyFilter query={query} onChange={({detail}) => setQuery(detail)} filteringProperties={PROPERTIES} i18nStrings={{filteringPlaceholder: 'Filter by property'}}/>
        <Pagination currentPageIndex={page} pagesCount={12} onChange={({detail}) => setPage(detail.currentPageIndex)}/>
        <Table items={[]} columnDefinitions={[{id: 'a', header: 'Job', cell: () => null}]} loading loadingText="Loading jobs" variant="embedded"/>
        <Table items={[]} columnDefinitions={[{id: 'a', header: 'Job', cell: () => null}]} errorText="Could not load jobs." variant="embedded"/>
    </SpaceBetween>;
}

function Editor() {
    const [value, setValue] = useState('{\n  "queue": "normal",\n  "nodes": 4\n}\n');
    const [preferences, setPreferences] = useState<CodeEditorProps.Preferences>({});
    return <CodeEditor value={value} language="json" onChange={({detail}) => setValue(detail.value)} editorContentHeight={160}
        preferences={preferences} onPreferencesChange={({detail}) => setPreferences(detail)} ariaLabel="Job parameters"/>;
}

function Everything() {
    return <ContentLayout header={<Header variant="h1" description="Every primitive in src/ui. Use it to check a change in both themes.">Design kit</Header>}>
        <Section title="Type"><Typography/></Section>
        <Section title="Buttons and links"><Buttons/></Section>
        <Section title="Feedback"><Feedback/></Section>
        <Section title="Forms"><Forms/></Section>
        <Section title="Menus, tabs and dialogs"><Overlays/></Section>
        <Section title="Tables"><Collection/></Section>
        <Section title="Charts"><Charts/></Section>
        <Section title="Code editor"><Editor/></Section>
        <Section title="Icons"><Icons/></Section>
    </ContentLayout>;
}

/** Dark and light side by side on wide screens, stacked on narrow ones. */
export default function Gallery() {
    const [density, setDensity] = useState<'comfortable' | 'compact'>('comfortable');
    return <div className="ui-gallery" data-density={density === 'compact' ? 'compact' : undefined}>
        <div className="ui-gallery__bar">
            <SegmentedControl label="Density" selectedId={density} onChange={({detail}) => setDensity(detail.selectedId as 'comfortable' | 'compact')}
                options={[{id: 'comfortable', text: 'Comfortable'}, {id: 'compact', text: 'Compact'}]}/>
        </div>
        <div className="ui-gallery__themes">
            <section data-theme="dark" className="ui-gallery__theme" aria-label="Dark theme"><Everything/></section>
            <section data-theme="light" className="ui-gallery__theme" aria-label="Light theme"><Everything/></section>
        </div>
        <Toasts/>
    </div>;
}
