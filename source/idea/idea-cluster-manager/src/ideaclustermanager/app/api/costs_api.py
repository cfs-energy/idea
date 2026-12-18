import ideaclustermanager

from ideasdk.api import ApiInvocationContext, BaseAPI
from ideadatamodel import (
    exceptions,
    GetUserCostsSummaryRequest,
    ListUserCostsRequest,
)
from ideasdk.utils import Utils

from ideaclustermanager.app.costs.my_costs_service import (
    MyCostsService,
    empty_user_costs,
)
from ideaclustermanager.app.costs.cost_explorer_bill import cost_explorer_active
from ideaclustermanager.app.costs.personal_costs_collector import (
    calibrate_listing,
    period_summary,
)
from ideaclustermanager.app.costs.personal_costs_store import (
    StoredPersonalCostsService,
    window_storage,
)
from ideaclustermanager.app.api.my_costs_api import costs_period
from ideaclustermanager.app.reporting.insights_service import InsightsService


class CostsAPI(BaseAPI):
    """
    the same measurements MyCosts serves, for every user, to administrators and to
    reporting readers. every method here is a read. kept a separate class from MyCostsAPI
    so that a self scoped page cannot quietly become an open one through a single
    invoke() holding both authorization rules.
    """

    def __init__(self, context: ideaclustermanager.AppContext):
        self.context = context
        self.my_costs = MyCostsService(context)
        # Stored projections only: an admin listing must never start a per-user computation.
        self.monthly_costs = StoredPersonalCostsService(context)
        # the cluster's job ratio, so a person's job rows match every report's
        self.insights = InsightsService(context)

        self.SCOPE_READ = f'{self.context.module_id()}/read'

        self.acl = {
            # an application token holding cluster-manager/read may list this,
            # which is what reporting integrations use.
            'Costs.ListUserCosts': {
                'scope': self.SCOPE_READ,
                'method': self.list_user_costs,
            },
            'Costs.GetUserSummary': {
                'scope': self.SCOPE_READ,
                'method': self.get_user_summary,
            },
            'Costs.GetUserCosts': {
                'scope': self.SCOPE_READ,
                'method': self.get_user_costs,
            },
        }

    def _listing_heads(self):
        try:
            return self.monthly_costs.listing_heads()
        except Exception as e:
            self.context.logger().warning(f'failed to read stored heads: {e}')
            return None

    def _stored_storage(self, row, heads, start_date, end_date, costs_for):
        # the head says it for this window when the collector has been through today
        head = (heads or {}).get(row.username, {})
        if head is None:
            return None, None  # no head: nothing stored, as get_costs would answer
        entry = head.get('listing')
        if (
            entry
            and entry.get('start_date') == start_date
            and entry.get('end_date') == end_date
        ):
            return entry.get('storage_cost'), entry.get('storage_gb')
        return window_storage(costs_for(row.username), start_date, end_date)

    def list_user_costs(self, context: ApiInvocationContext):
        period = costs_period(
            context.get_request_payload_as(ListUserCostsRequest), self.context
        )
        heads = self._listing_heads()
        billed = cost_explorer_active(self.context)
        # stored desktop figures are calibrated already, so a billed listing measures
        # them again as list-price estimates before scaling every row the same way.
        # shortcut: that is one full desktop read per view; store the estimate beside the
        # calibrated figure in the head if the listing gets slow.
        measured = None if billed else heads
        result = (
            self.my_costs.list_user_costs(measured)
            if period is None
            else self.my_costs.list_user_costs(measured, period)
        )
        stored = {}

        def costs_for(username):
            if username not in stored:
                stored[username] = self.monthly_costs.get_costs(username)
            return stored[username]

        calibrate_listing(result, costs_for, self.context)
        storage_metrics = getattr(self.context, 'storage_metrics', None)
        configuration = (
            storage_metrics.configuration_status()
            if storage_metrics is not None
            else dict(status='disabled', reason='metrics_disabled')
        )
        storage_disabled = (
            storage_metrics is None
            or not storage_metrics.is_enabled()
            or not storage_metrics.targets()
        )
        result.storage_disabled = storage_disabled
        result.storage_configuration_status = configuration.get('status')
        result.storage_configuration_reason = configuration.get('reason')
        result.storage_metrics_provider = configuration.get('provider')
        result.storage_has_efs = configuration.get('has_efs')
        result.storage_data_available = False
        if storage_disabled:
            for row in result.listing or []:
                row.total_cost_excludes_storage = True
            result.storage_unavailable = False
            context.success(result)
            return

        storage_unavailable = False
        listed = {row.username for row in result.listing or []}
        # an owner with stored data and no activity in the window has no row yet
        result.listing = (result.listing or []) + [
            empty_user_costs(username)
            for username in sorted(heads or {})
            if username not in listed
        ]
        for row in result.listing:
            try:
                cost, gigabytes = self._stored_storage(
                    row, heads, result.start_date, result.end_date, costs_for
                )
            except Exception as e:
                self.context.logger().warning(
                    f'failed to read stored costs for {row.username}: {e}'
                )
                storage_unavailable = True
                row.total_cost_excludes_storage = True
                continue
            # the stored daily storage amounts that fall in the listing's own window, so
            # storage is summed over the same days as jobs and desktops, not month to date.
            if cost is None:
                row.total_cost_excludes_storage = True
                continue
            result.storage_data_available = True
            row.storage_cost = cost
            row.storage_gb = gigabytes
            row.storage_cost_period = f'{result.start_date} through {result.end_date}'
            row.total_cost = round((row.total_cost or 0) + (row.storage_cost or 0), 2)
        result.listing = [
            row for row in result.listing if row.username in listed or row.storage_cost
        ]
        result.listing.sort(key=lambda row: row.total_cost or 0, reverse=True)
        result.storage_unavailable = storage_unavailable
        context.success(result)

    def get_user_summary(self, context: ApiInvocationContext):
        request = context.get_request_payload_as(GetUserCostsSummaryRequest)
        if Utils.is_empty(request.username):
            raise exceptions.invalid_params('username is required')
        # with or without a period, calibrated as the stored summary is and marked
        period = costs_period(request, self.context)
        context.success(
            period_summary(
                self.context,
                request.username,
                period,
                lambda: self.monthly_costs.get_costs(request.username),
                None if period is None else self.insights.job_ratio(period),
            )
        )

    def get_user_costs(self, context: ApiInvocationContext):
        request = context.get_request_payload_as(GetUserCostsSummaryRequest)
        if Utils.is_empty(request.username):
            raise exceptions.invalid_params('username is required')
        context.success(self.monthly_costs.get_costs(request.username))

    def invoke(self, context: ApiInvocationContext):
        acl_entry = Utils.get_value_as_dict(context.namespace, self.acl)
        if acl_entry is None:
            raise exceptions.unauthorized_access()

        acl_entry_scope = Utils.get_value_as_string('scope', acl_entry)
        if context.is_authorized(
            elevated_access=True, scopes=[acl_entry_scope]
        ) or self.can_read_reporting(context):
            acl_entry['method'](context)
        else:
            raise exceptions.unauthorized_access()

    @staticmethod
    def can_read_reporting(context) -> bool:
        # the reporting capability, granted exactly as Reporting.* grants it
        predicate = getattr(context, 'can_read_reporting', None)
        return bool(predicate and predicate())
