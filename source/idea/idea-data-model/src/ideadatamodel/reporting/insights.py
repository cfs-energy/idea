"""Reporting insights wire contract. Decimal amounts serialize as strings."""

from datetime import date, datetime
from decimal import Decimal
from typing import Literal

from pydantic import ConfigDict, Field
from ideadatamodel import IdeaOpenAPISpecEntry
from .reporting_api import (
    ReportingPeriodRequest,
    ReportingProject,
    ReportingUsername,
    ReportingWireModel,
)


class InsightModel(ReportingWireModel):
    model_config = ConfigDict(extra='forbid', allow_inf_nan=False)


class InsightsPeriod(InsightModel):
    start: date
    end: date
    label: str


class Ranked(InsightModel):
    name: str
    cost: Decimal
    count: int | None = None
    share_pct: float


class JobRow(InsightModel):
    job_id: str
    name: str | None = None
    owner: str
    project: str | None = None
    queue: str | None = None
    instance_type: str | None = None
    nodes: int | None = None
    requested_cores: int | None = None
    used_cores: float | None = None
    requested_memory_gib: float | None = None
    peak_memory_gib: float | None = None
    instance_memory_gib: float | None = None
    finished_at: datetime
    elapsed_hours: float | None = None
    cost: Decimal | None = None
    cpu_efficiency_pct: float | None = None
    memory_efficiency_pct: float | None = None
    walltime_efficiency_pct: float | None = None
    wasted_core_hours: float | None = None


class DailyProjectCost(InsightModel):
    date: date
    project: str
    cost: Decimal


class DailyUserCost(InsightModel):
    date: date
    user: str
    cost: Decimal


class JobsInsights(InsightModel):
    count: int = 0
    cost: Decimal | None = None
    # no longer set: it was a hypothetical reserved-instance discount. kept so stored
    # snapshots, which carry it, still validate.
    savings: Decimal | None = None
    cpu_efficiency_pct: float | None = None
    cpu_efficiency_weighted_pct: float | None = None
    memory_efficiency_pct: float | None = None
    walltime_efficiency_pct: float | None = None
    wasted_core_hours: float | None = None
    wasted_cost: Decimal | None = None
    # cost of the jobs behind the efficiency figures, the base wasted_cost is a share of
    efficiency_cost: Decimal | None = None
    jobs_with_efficiency: int = 0
    # finished jobs with no price: they count in `count` and in no cost figure
    unpriced: int = 0
    # a person's report: their billed spend (cost) less their rows, which are estimates
    # scaled by the cluster's ratio so a job costs the same on every page. None elsewhere.
    billed_adjustment: Decimal | None = None
    by_user: list[Ranked] = Field(default_factory=list)
    by_project: list[Ranked] = Field(default_factory=list)
    by_queue: list[Ranked] = Field(default_factory=list)
    by_instance_family: list[Ranked] = Field(default_factory=list)
    daily_by_project: list[DailyProjectCost] = Field(default_factory=list)
    costliest: list[JobRow] = Field(default_factory=list)
    least_efficient: list[JobRow] = Field(default_factory=list)


class DesktopRow(InsightModel):
    idea_session_id: str
    name: str | None = None
    owner: str
    project: str | None = None
    instance_type: str | None = None
    checked_hours: float
    idle_hours: float
    idle_pct: float
    idle_cost: Decimal | None = None


class DesktopsInsights(InsightModel):
    cost: Decimal | None = None
    hours: float | None = None
    count: int = 0
    # as on jobs: a person's billed desktop spend less by_project at the cluster's ratio
    billed_adjustment: Decimal | None = None
    by_user: list[Ranked] = Field(default_factory=list)
    by_project: list[Ranked] = Field(default_factory=list)
    daily_top_users: list[DailyUserCost] = Field(default_factory=list)
    # earliest day with stored desktop costs; earlier days of a long period have none
    available_from: date | None = None
    # days in the period the collector could not cost; not the same as a $0 day
    missing_days: int = 0
    # from the idle stop's checks; desktops without checks are left out, never counted as in use
    desktops_with_activity: int = 0
    # desktops with any idle time, counted before least_efficient is cut to 25
    idle_desktops: int = 0
    checked_hours: float | None = None
    idle_hours: float | None = None
    idle_cost: Decimal | None = None
    idle_by_user: list[Ranked] = Field(default_factory=list)
    idle_by_project: list[Ranked] = Field(default_factory=list)
    least_efficient: list[DesktopRow] = Field(default_factory=list)


class StorageUser(InsightModel):
    name: str
    bytes: int
    cost: Decimal | None = None


class StorageTierDaily(InsightModel):
    date: date
    tier: Literal['ssd', 'capacity_pool']
    bytes: int


StorageCategory = Literal[
    'ssd', 'capacity_pool', 'throughput', 'backups', 'scratch', 'transfer', 'other'
]


class StorageCategoryCost(InsightModel):
    category: StorageCategory
    cost: Decimal


class StorageCategoryDaily(InsightModel):
    date: date
    category: StorageCategory
    cost: Decimal


class OrphanedItem(InsightModel):
    # desktop_disk: a desktop disk attached to nothing, its desktop gone.
    # user_storage: data stored by a deleted or disabled account.
    kind: Literal['desktop_disk', 'user_storage']
    name: str
    owner: str | None = None
    bytes: int | None = None
    # the period's cost; None when it has no price
    cost: Decimal | None = None
    # disks are priced at the list rate; user storage follows the report's basis
    estimate: bool = True


class OrphanedStorage(InsightModel):
    cost: Decimal | None = None
    bytes: int = 0
    items: list[OrphanedItem] = Field(default_factory=list)


class StorageInsights(InsightModel):
    cost: Decimal | None = None
    used_bytes: int | None = None
    by_user: list[StorageUser] = Field(default_factory=list)
    tier_daily: list[StorageTierDaily] = Field(default_factory=list)
    # the Cost Explorer storage bill allocated by quota share, by usage-type category
    by_category: list[StorageCategoryCost] = Field(default_factory=list)
    daily_by_category: list[StorageCategoryDaily] = Field(default_factory=list)
    # storage still paid for with nobody to use it. None when it could not be measured,
    # which is not the same as none.
    orphaned: OrphanedStorage | None = None


class BudgetInsight(InsightModel):
    project: str
    # the project's id: the key of its row in the project table and of the project filter
    project_id: str | None = None
    budget_name: str
    limit: Decimal
    spent: Decimal
    forecast: Decimal | None = None
    pct_at_forecast: float | None = None
    headroom: Decimal | None = None
    status: Literal['ok', 'watch', 'over']
    # the AWS Budgets time unit; limit, spent and forecast cover one period of it
    time_unit: Literal['DAILY', 'MONTHLY', 'QUARTERLY', 'ANNUALLY', 'CUSTOM'] | None = (
        None
    )
    # the current budget period, UTC dates
    period_start: date | None = None
    period_end: date | None = None
    # limit and forecast as a monthly equivalent, for summing budgets of different
    # units; None when the unit does not convert
    monthly_limit: Decimal | None = None
    monthly_forecast: Decimal | None = None


class DailyFacetCost(InsightModel):
    date: date
    facet: Literal['desktop_disks', 'ai']
    cost: Decimal


class ReportingInsights(InsightModel):
    period: InsightsPeriod
    currency: str
    updated_at: datetime
    jobs: JobsInsights = Field(default_factory=JobsInsights)
    desktops: DesktopsInsights = Field(default_factory=DesktopsInsights)
    storage: StorageInsights = Field(default_factory=StorageInsights)
    budgets: list[BudgetInsight] = Field(default_factory=list)
    # desktop disk and AI spend by day, the stored figures the summary's disk and AI
    # totals add up. Both are estimates: disks at the volume rate, AI a token share of
    # the project's Bedrock spend. Jobs, desktops and storage have their own daily lists.
    daily_by_facet: list[DailyFacetCost] = Field(default_factory=list)
    notes: list[str] = Field(default_factory=list, max_length=3)
    # sources that could not be read for this report, so empty does not mean none
    unavailable: list[str] = Field(default_factory=list)
    # the last day Cost Explorer has billed; later days of the period are pending
    billed_through: date | None = None
    # Cost Explorer had no bill for the period (or the cluster keeps none): job, desktop
    # and storage figures are list-price estimates
    fallback_estimate: bool = False


class GetReportingInsightsRequest(ReportingPeriodRequest):
    username: ReportingUsername | None = None
    # one project's jobs and budget. Only job spend is attributed to projects, so the
    # desktop and storage sections stay empty under this filter.
    project: ReportingProject | None = None


GetReportingInsightsResult = ReportingInsights
GetMyCostsInsightsRequest = ReportingPeriodRequest
GetMyCostsInsightsResult = ReportingInsights

OPEN_API_SPEC_ENTRIES_REPORTING_INSIGHTS = [
    IdeaOpenAPISpecEntry(
        namespace=namespace,
        request=request,
        result=ReportingInsights,
        is_listing=False,
        is_public=False,
    )
    for namespace, request in (
        ('Reporting.GetInsights', GetReportingInsightsRequest),
        ('MyCosts.GetInsights', GetMyCostsInsightsRequest),
    )
]
