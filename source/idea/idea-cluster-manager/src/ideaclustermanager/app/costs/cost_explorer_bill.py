"""
The account's Cost Explorer bill (amortized) as IDEA keeps it, and the one allocation of it
every surface uses: My costs, Reporting and the idea.storage.cost metric read the same
records through these functions, so they agree.

The cost metrics run stores one SYSTEM record per billed day:

  storage-bill:<YYYY-MM-DD>  {usage_type: amortized USD} for Amazon FSx and EFS
  compute-bill:<YYYY-MM-DD>  {'rows': [[module, project, owner, amortized USD], ...]}

Bills are keyed by UTC date, and so are the share:<day> quota records they are allocated
by. A day without a record has not been billed yet: it is pending. A period the bill has no
data for at all, or a cluster without the bill (GovCloud), falls back to list-price
estimates (fallback_multiplier, storage_rates), which every surface marks as estimates.
"""

import json
import re
from collections import defaultdict

from ideaclustermanager.app.costs.personal_costs_store import SYSTEM
from ideasdk.aws.compute_rate import compute_rate_multiplier, cost_explorer_enabled

STORAGE_BILL = 'storage-bill:'
COMPUTE_BILL = 'compute-bill:'
UNKNOWN = 'unknown'
CATEGORIES = (
    'ssd',
    'capacity_pool',
    'throughput',
    'backups',
    'scratch',
    'transfer',
    'other',
)
# use2-, usw2-, euc1-, apse2-: Cost Explorer prefixes usage types outside us-east-1
_REGION = re.compile(r'^[a-z]{2,4}\d-')


def tag_value(value) -> str:
    """lower case, spaces folded; empty is 'unknown' so a Cost Explorer family stays a partition."""
    text = str(value).strip().lower() if value is not None else ''
    return text.replace(' ', '_') if text else UNKNOWN


def categorize(usage_type: str) -> str:
    """the storage category of an FSx or EFS usage type, matched on its suffix."""
    suffix = _REGION.sub('', str(usage_type or '').strip().lower(), count=1)
    if 'backup' in suffix:
        return 'backups'
    if suffix.startswith('datatransfer'):
        return 'transfer'
    if 'throughput' in suffix or 'iops' in suffix:
        return 'throughput'
    if 'cpool' in suffix:
        # capacity-pool storage and its read and write requests
        return 'capacity_pool'
    if suffix.startswith('storage') and 'ssd' in suffix:
        return 'ssd'
    if suffix.startswith('storage') and 'saz' not in suffix and 'maz' not in suffix:
        # ONTAP storage carries a deployment qualifier (saz/maz); Lustre's does not
        return 'scratch'
    return 'other'


def cost_explorer_active(context) -> bool:
    """
    whether this cluster reads its bill from Cost Explorer: the cost metrics run that stores
    it is on (CostMetricsService.is_enabled). Without it, GovCloud for one, surfaces keep
    list-price estimates.
    """
    try:
        return cost_explorer_enabled(context.config(), context.aws().aws_partition())
    except Exception:
        return False


def fallback_multiplier(context) -> float:
    """
    the effective compute rate to apply, when read, to the list-price job and desktop rows of
    a period the bill has no data for. Without the bill the rows already carry it
    (ideasdk.aws.compute_rate.list_rate_multiplier), so it is 1.0 there.
    """
    if not cost_explorer_active(context):
        return 1.0
    return compute_rate_multiplier(
        context.config(), context.logger('cost-explorer-bill')
    )


def has_bills(store, first, last) -> bool:
    """whether the bill has any compute or storage day in first..last inclusive."""
    return any(
        next(iter(store.records(SYSTEM, f'{prefix}{first}', f'{prefix}{last}')), None)
        is not None
        for prefix in (COMPUTE_BILL, STORAGE_BILL)
    )


def read_bills(store, prefix, first, last):
    """{day: stored value} for the billed days first..last inclusive."""
    bills = {}
    for row in store.records(SYSTEM, f'{prefix}{first}', f'{prefix}{last}'):
        value = store.resolve_source(SYSTEM, json.loads(row['payload']))
        if value is not None:
            bills[row['record'][len(prefix) :]] = value
    return bills


def ontap_filesystems(context):
    """the ids of the ONTAP file systems: the only ones with per-user quota measurements."""
    entries = context.config().get_config('shared-storage', default={}) or {}
    return {
        (entry.get('fsx_netapp_ontap', None) or {}).get('file_system_id', None)
        for entry in entries.values()
        if hasattr(entry, 'get') and entry.get('provider', None) == 'fsx_netapp_ontap'
    } - {None}


def by_category(bill):
    """{category: amortized} of one day's storage bill."""
    totals = defaultdict(float)
    for usage_type, value in (bill or {}).items():
        totals[categorize(usage_type)] += float(value or 0)
    return dict(totals)


def storage_allocation(bill, share_rows, ontap):
    """
    {user: {category: cost}} for one day: each category of the day's bill times the user's
    share, user quota bytes / the sum of total_bytes across the day's complete ONTAP share
    rows. Lustre (scratch) and data transfer are allocated by the same share: there is no
    per-user Lustre measurement. Bytes no user holds keep their cost unassigned. None when
    the day has no complete ONTAP share row, so no user cost can be known.
    """
    rows = [
        row
        for row in share_rows
        if row.get('complete') is True and row.get('filesystem_id') in ontap
    ]
    total = sum(float(row.get('total_bytes') or 0) for row in rows)
    if not rows or total <= 0:
        return None
    held = defaultdict(float)
    for row in rows:
        for user, value in (row.get('users') or {}).items():
            if isinstance(value, (int, float)) and value >= 0:
                held[user] += float(value)
    categories = by_category(bill)
    return {
        user: {category: cost * value / total for category, cost in categories.items()}
        for user, value in held.items()
    }


def owned_rows(bill, module):
    """
    one day's (project, owner, amortized) rows of a module that carry an owner tag: the
    resources a user ran. The module's own hosts (scheduler, controller) carry none.
    """
    module = tag_value(module)
    return [
        (row_project, row_owner, float(value or 0))
        for row_module, row_project, row_owner, value in (bill or {}).get('rows', [])
        if row_module == module and row_owner != UNKNOWN
    ]


def compute_spend(bill, module, owner=None, project=None):
    """one day's owned spend in a module, narrowed to an owner and/or project tag."""
    owner = tag_value(owner) if owner is not None else None
    project = tag_value(project) if project is not None else None
    return sum(
        value
        for row_project, row_owner, value in owned_rows(bill, module)
        if (owner is None or row_owner == owner)
        and (project is None or row_project == project)
    )


def calibration(actual, estimate):
    """
    actual spend over the list-price estimate of the same scope: what scales per-job and
    per-desktop rows so they add up to the bill. None when either side is unknown or zero.
    """
    if actual is None or estimate is None:
        return None
    actual, estimate = float(actual), float(estimate)
    return actual / estimate if estimate > 0 and actual >= 0 else None
