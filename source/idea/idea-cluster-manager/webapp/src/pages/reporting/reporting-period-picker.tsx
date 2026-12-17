import {DateRangePicker, DateRangePickerProps, FormField, SegmentedControl} from '../../ui';
import {ReportingPeriod, ReportingSummaryRequest} from '../../client/reporting-model';

export const REPORTING_PERIODS = [
    {value: 'this_month', label: 'This month'},
    {value: 'last_month', label: 'Last month'},
    {value: 'last_30_days', label: 'Last 30 days'},
    {value: 'custom', label: 'Custom'}
];

export function clusterDate(timezone: string, date = new Date()): string {
    const parts = new Intl.DateTimeFormat('en-CA', {timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit'}).formatToParts(date);
    return ['year', 'month', 'day'].map(type => parts.find(part => part.type === type)!.value).join('-');
}

// Choosing Custom isn't a mistake: nothing is wrong until a date has been picked.
export const datesPicked = (period: ReportingSummaryRequest) => period.period !== 'custom' || !!period.start_date || !!period.end_date;
export function validateReportingPeriod(period: ReportingSummaryRequest, timezone?: string): string | undefined {
    if (period.period !== 'custom') return;
    const start = period.start_date ?? '';
    const end = period.end_date ?? '';
    const valid = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
    if (!valid(start) || !valid(end)) return 'Choose valid start and end dates.';
    if (start > end) return 'End date must be on or after start date.';
    if ((Date.parse(end) - Date.parse(start)) / 86400000 + 1 > 366) return 'Choose at most 366 days, including the end date.';
    if (timezone && end > clusterDate(timezone)) return 'Future dates are not available in the cluster timezone.';
}

// The period lives in the URL (period, start_date, end_date); this only reads and asks to change it.
export default function ReportingPeriodPicker({value, timezone, onChange, customOnly = false}: {
    value: ReportingSummaryRequest;
    /** only the custom dates: the presets live in a menu elsewhere */
    customOnly?: boolean;
    timezone?: string;
    onChange: (value: ReportingSummaryRequest) => void;
}) {
    const range: DateRangePickerProps.Value | null = value.start_date && value.end_date ? {type: 'absolute', startDate: value.start_date, endDate: value.end_date} : null;
    return <div className="costs-period">
        {!customOnly && <FormField>
            <SegmentedControl label="Reporting period" selectedId={value.period} options={REPORTING_PERIODS.map(option => ({id: option.value, text: option.label}))}
                onChange={({detail}) => onChange({period: detail.selectedId as ReportingPeriod})}/>
        </FormField>}
        {value.period === 'custom' && <FormField label="Custom dates" description={`${timezone ? `Dates in ${timezone}. ` : ''}Up to 366 days, including the end date.`}
            constraintText={datesPicked(value) ? undefined : 'Pick a start and end date.'} errorText={datesPicked(value) ? validateReportingPeriod(value, timezone) : undefined}>
            <DateRangePicker dateOnly rangeSelectorMode="absolute-only" value={range} ariaLabel="Custom reporting dates" showClearButton={false}
                maxDate={timezone ? clusterDate(timezone) : undefined}
                isDateEnabled={date => !timezone || `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}` <= clusterDate(timezone)}
                dateDisabledReason={() => 'Future dates are not available.'}
                isValidRange={range => {
                    const error = validateReportingPeriod({period: 'custom', start_date: range?.type === 'absolute' ? range.startDate : '', end_date: range?.type === 'absolute' ? range.endDate : ''}, timezone);
                    return error ? {valid: false, errorMessage: error} : {valid: true};
                }}
                onChange={({detail}) => {
                    if (detail.value?.type === 'absolute') onChange({period: 'custom', start_date: detail.value.startDate, end_date: detail.value.endDate});
                }}/>
        </FormField>}
    </div>;
}
