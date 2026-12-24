// A project's budget beside one job: the budget details, and how the limit splits into spent,
// forecast to add and left, as a pie with each segment's amount and share.
import {ColumnLayout, Container, Header, KeyValuePairs, PieChart} from "../ui"
import {SocaJobEstimatedBudgetUsage} from '../client/data-model';
import Utils from '../common/utils';

/** embedded: inside another card (submit Details), a section with no border of its own */
export function buildBudgetUsage(budget: SocaJobEstimatedBudgetUsage, asOf?: string, embedded = false) {
    const limit = budget.budget_limit?.amount || 0
    const actual = budget.actual_spend?.amount || 0
    const forecast = budget.forecasted_spend?.amount || 0
    const noForecast = !forecast && actual > 0
    // the larger of spent and forecast: a budget with no forecast yet still has spending against it
    const left = limit - Math.max(actual, forecast)
    const amount = (value: number) => Utils.getFormattedAmount({amount: value, unit: budget.budget_limit?.unit})
    return (
        <Container className={embedded ? 'hpc-budget--embedded' : undefined} variant={embedded ? 'embedded' : 'default'} disableContentPaddings={embedded} disableHeaderPaddings={embedded} header={<Header variant={embedded ? 'h3' : 'h2'} description={asOf ? `Project budget when this job finished (${new Date(asOf).toLocaleDateString()}).` : undefined}>Budget overview</Header>}>
            <ColumnLayout columns={2}>
                <KeyValuePairs columns={2} items={[
                    {label: 'Budget name', value: budget.budget_name},
                    {label: 'Budget limit', value: <span className="mono">{Utils.getFormattedAmount(budget.budget_limit)}</span>},
                    {label: 'Actual spend', value: <span className="mono">{Utils.getFormattedAmount(budget.actual_spend)}</span>},
                    {label: 'Forecasted spend', value: noForecast ? 'No forecast yet' : <span className="mono">{Utils.getFormattedAmount(budget.forecasted_spend)}</span>},
                    {label: left < 0 ? 'Over budget by' : 'Left after forecast', value: <span className="mono">{amount(Math.abs(left))}</span>},
                    ...(budget.job_usage_percent !== undefined ? [{label: 'Job budget impact', value: <span className="mono">{budget.job_usage_percent.toFixed(2)}%</span>}] : [])
                ]}/>
                <PieChart ariaLabel="Budget allocation" size="small"
                    data={[
                        {title: 'Actual spend', value: Number(actual.toFixed(2))},
                        {title: 'Forecast to add', value: Number(Math.max(0, forecast - actual).toFixed(2))},
                        {title: 'Left after forecast', value: Number(Math.max(0, left).toFixed(2))}
                    ]}
                    // the legend already shows the title and share: the description adds only the amount
                    segmentDescription={datum => amount(datum.value)}
                    empty="No spending or limit to show"/>
            </ColumnLayout>
        </Container>
    )
}
