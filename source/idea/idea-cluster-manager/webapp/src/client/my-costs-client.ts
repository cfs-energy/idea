import {
    GetMyCostsResult,
    GetCostTickerRequest,
    GetCostTickerResult,
    GetInstanceTypeRatesRequest,
    GetInstanceTypeRatesResult,
    GetMyCostsSummaryRequest,
    GetMyCostsSummaryResult,
    GetUserCostsSummaryRequest,
    ListUserCostsRequest,
    ListUserCostsResult
} from './data-model'
import IdeaBaseClient, {IdeaBaseClientProps} from "./base-client";
import {ReportingInsights, ReportingPeriodRequest} from './reporting-model';

// the most sizes MyCosts.GetInstanceTypeRates answers for at once
const RATES_PER_CALL = 200

export interface MyCostsClientProps extends IdeaBaseClientProps {
}

class MyCostsClient extends IdeaBaseClient<MyCostsClientProps> {
    getInsights(request: ReportingPeriodRequest): Promise<ReportingInsights> {
        return this.apiInvoker.invoke_alt('MyCosts.GetInsights', request);
    }

    getCostTicker(req: GetCostTickerRequest = {}): Promise<GetCostTickerResult> {
        return this.apiInvoker.invoke_alt<GetCostTickerRequest, GetCostTickerResult>('MyCosts.GetCostTicker', req)
    }

    refresh(): Promise<GetMyCostsResult> {
        return this.apiInvoker.invoke_alt('MyCosts.Refresh', {})
    }

    getCosts(req: GetMyCostsSummaryRequest): Promise<GetMyCostsResult> {
        return this.apiInvoker.invoke_alt<GetMyCostsSummaryRequest, GetMyCostsResult>('MyCosts.GetCosts', req)
    }

    getSummary(req: GetMyCostsSummaryRequest): Promise<GetMyCostsSummaryResult> {
        return this.apiInvoker.invoke_alt<GetMyCostsSummaryRequest, GetMyCostsSummaryResult>(
            'MyCosts.GetSummary',
            req
        )
    }

    /** On-demand prices for any number of sizes. A size with no price is undefined; a size whose
     *  request failed is left out, so the caller can ask again. */
    async listRates(instanceTypes: Iterable<string>, baseOs?: string): Promise<Map<string, number | undefined>> {
        const types = [...new Set(instanceTypes)]
        const listed = new Map<string, number | undefined>()
        for (let i = 0; i < types.length; i += RATES_PER_CALL) {
            const batch = types.slice(i, i + RATES_PER_CALL)
            const rates = await this.getInstanceTypeRates({instance_types: batch, base_os: baseOs}).then(result => result.rates ?? {}).catch(() => undefined)
            if (rates) batch.forEach(type => listed.set(type, rates[type] > 0 ? rates[type] : undefined))
        }
        return listed
    }

    // Any user: public list rates by size, priced as a recorded desktop hour is.
    getInstanceTypeRates(req: GetInstanceTypeRatesRequest): Promise<GetInstanceTypeRatesResult> {
        return this.apiInvoker.invoke_alt<GetInstanceTypeRatesRequest, GetInstanceTypeRatesResult>('MyCosts.GetInstanceTypeRates', req)
    }

    // Admin only, enforced by the server. One row per user with a measured cost in the window.
    listUserCosts(req: ListUserCostsRequest): Promise<ListUserCostsResult> {
        return this.apiInvoker.invoke_alt<ListUserCostsRequest, ListUserCostsResult>(
            'Costs.ListUserCosts',
            req
        )
    }

    // Admin only, enforced by the server. The same summary as MyCosts.GetSummary, for the named user.
    getUserSummary(req: GetUserCostsSummaryRequest): Promise<GetMyCostsSummaryResult> {
        return this.apiInvoker.invoke_alt<GetUserCostsSummaryRequest, GetMyCostsSummaryResult>(
            'Costs.GetUserSummary',
            req
        )
    }

    // Admin only. Calendar-month costs from the same cached service as the personal billboard.
    getUserCosts(req: GetUserCostsSummaryRequest): Promise<GetMyCostsResult> {
        return this.apiInvoker.invoke_alt<GetUserCostsSummaryRequest, GetMyCostsResult>(
            'Costs.GetUserCosts',
            req
        )
    }

}

export default MyCostsClient
