import re
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone

import ideaclustermanager

from ideasdk.api import ApiInvocationContext, BaseAPI
from ideasdk.aws.ec2_price_list import operating_system_of
from ideadatamodel import (
    exceptions,
    GetInstanceTypeRatesRequest,
    GetInstanceTypeRatesResult,
    GetMyCostsSummaryRequest,
    ReportingPeriodRequest,
)
from pydantic import ValidationError
from ideaclustermanager.app.reporting.insights_service import InsightsService
from ideaclustermanager.app.reporting.reporting_service import resolve_period

from ideaclustermanager.app.costs.my_costs_service import MyCostsService
from ideaclustermanager.app.costs.personal_costs_collector import period_summary
from ideaclustermanager.app.costs.personal_costs_store import StoredPersonalCostsService


INSTANCE_TYPE_PATTERN = re.compile(r'[a-z0-9-]{1,32}\.[a-z0-9-]{1,32}')
MAX_RATE_TYPES = 200


def costs_period(request, context):
    """
    a summary or listing request's period, resolved as reporting resolves it, or None
    for the trailing window the stored figures cover
    """
    if request.period is None:
        if request.start_date is not None or request.end_date is not None:
            raise exceptions.invalid_params(
                'Dates are accepted only for a custom period'
            )
        return None
    zone = context.config().get_string('cluster.timezone', 'UTC') or 'UTC'
    return resolve_period(request, zone, datetime.now(timezone.utc))


class MyCostsAPI(BaseAPI):
    """
    what the cluster recorded against the caller. every method is scoped to the token's
    own username and the request model carries no username field, so no shape of this
    request asks about somebody else. an administrator uses the admin pages instead.
    """

    def __init__(self, context: ideaclustermanager.AppContext):
        self.context = context
        self.insights = InsightsService(context)
        self.my_costs = StoredPersonalCostsService(context)
        self.monthly_costs = StoredPersonalCostsService(context)

    def get_summary(self, context: ApiInvocationContext):
        username = context.get_username()
        period = costs_period(
            context.get_request_payload_as(GetMyCostsSummaryRequest), self.context
        )
        if period is None:
            context.success(self.my_costs.get_summary(username=username))
            return
        # an empty username is refused before anything is read
        self.monthly_costs.authorize(username)
        context.success(
            period_summary(
                self.context,
                username,
                period,
                lambda: self.monthly_costs.get_costs(username),
                self.insights.job_ratio(period),
            )
        )

    def get_instance_type_rates(self, context: ApiInvocationContext):
        """
        list rates are public, so any portal user may ask; the request names sizes only,
        never a person. a size with no price is left out rather than sent as zero.
        """
        request = context.get_request_payload_as(GetInstanceTypeRatesRequest)
        types = sorted(set(request.instance_types or []))
        if len(types) > MAX_RATE_TYPES or not all(
            isinstance(t, str) and INSTANCE_TYPE_PATTERN.fullmatch(t) for t in types
        ):
            raise exceptions.invalid_params('Invalid instance types')
        base_os = request.base_os
        if base_os is not None and not re.fullmatch(r'[a-z0-9]{1,32}', base_os):
            raise exceptions.invalid_params('Invalid base os')
        pricing = MyCostsService(self.context)
        # one listing prices every size; if it cannot be read each size is asked for alone
        self.context.aws_util().read_ec2_unit_prices(operating_system_of(base_os))
        with ThreadPoolExecutor(max_workers=8) as pool:
            prices = list(
                pool.map(lambda kind: pricing._ondemand_price(kind, base_os), types)
            )
        context.success(
            GetInstanceTypeRatesResult(
                rates={t: round(p, 4) for t, p in zip(types, prices) if p}
            )
        )

    def invoke(self, context: ApiInvocationContext):
        # authorized, not merely authenticated: removing a user from the module
        # group has to take the page away with them.
        if not context.is_authorized_user():
            raise exceptions.unauthorized_access()

        if context.namespace == 'MyCosts.GetInsights':

            def authorize():
                return (
                    context.is_authorized_user()
                    and context.has_access_token()
                    and context.is_authenticated_user()
                    and not context.is_unix_domain_socket_invocation()
                    and bool(context.get_username())
                )

            if not authorize():
                raise exceptions.unauthorized_access()
            if any(
                key in context.header
                for key in (
                    'actor',
                    'username',
                    'cluster',
                    'cluster_name',
                    'actor_id',
                    'cluster_id',
                )
            ):
                raise exceptions.invalid_params(
                    'Reporting identity comes from authentication'
                )
            payload = dict(context.request_payload or {})
            fresh = payload.pop('refresh', False) is True
            try:
                request = ReportingPeriodRequest.model_validate(payload)
            except ValidationError:
                raise exceptions.invalid_params('Invalid reporting request') from None
            result = self.insights.get_insights(
                request, authorize, username=context.get_username(), fresh=fresh
            )
            payload = result.model_dump(mode='json', exclude_none=False)
            for section in ('jobs', 'desktops', 'storage'):
                payload[section].pop('by_user', None)
            context.success(payload)
        elif context.namespace == 'MyCosts.GetCosts':
            context.success(self.monthly_costs.get_costs(context.get_username()))
        elif context.namespace == 'MyCosts.GetCostTicker':
            context.success(self.monthly_costs.get_ticker(context.get_username()))
        elif context.namespace == 'MyCosts.Refresh':
            context.success(self.monthly_costs.refresh(context.get_username()))
        elif context.namespace == 'MyCosts.GetSummary':
            self.get_summary(context)
        elif context.namespace == 'MyCosts.GetInstanceTypeRates':
            self.get_instance_type_rates(context)
        else:
            raise exceptions.unauthorized_access()
