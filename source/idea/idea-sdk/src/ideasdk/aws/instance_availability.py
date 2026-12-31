#  Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
#
#  Licensed under the Apache License, Version 2.0 (the "License"). You may not use this file except in compliance
#  with the License. A copy of the License is located at
#
#      http://www.apache.org/licenses/LICENSE-2.0
#
#  or in the 'license' file accompanying this file. This file is distributed on an 'AS IS' BASIS, WITHOUT WARRANTIES
#  OR CONDITIONS OF ANY KIND, express or implied. See the License for the specific language governing permissions
#  and limitations under the License.

"""
Instance capacity hints from EC2 Spot placement scores, shared by the desktop controller (desktop
sizes) and the scheduler (queue instance types).

The leader asks EC2 every 30 minutes how likely one instance is to be placed in each desktop zone
(a score of 1 to 10), and keeps the latest scores plus 7 days of daily counts. A GPU size is
scored alone; EC2 needs three types for other families, so a family is scored from three of its
sizes and that reading stands for all of them. Desktops launch On-Demand, so a score is a hint and
never blocks a launch. EC2 may refuse new request shapes in a 24-hour window, so each pass repeats
the same requests.
"""

import re
import time
from datetime import datetime, timezone
from typing import Dict, Iterable, List, Optional, Set, Tuple

from ideasdk.utils import Utils

TABLE_SUFFIX = 'instance-availability'
DEFAULT_INTERVAL_SECONDS = 30 * 60
# EC2 refuses new request shapes past about 50 a day per account (MaxConfigLimitExceeded), and a
# pass repeats the same shapes, so a pass is capped below that; what is past it is logged.
# shortcut: a fixed cap for the whole cluster; ask AWS Support for more before raising it
MAX_REQUESTS_PER_PASS = 40
HISTORY_DAYS = 7
GPU_FAMILY = re.compile(r'^(g|gr|p)\d')

AVAILABLE, LIMITED, UNAVAILABLE = 'available', 'limited', 'unavailable'


def table_name(context) -> str:
    return f'{context.cluster_name()}.{context.module_id()}.{TABLE_SUFFIX}'


def initialize_table(context):
    """pk: the instance type"""
    name = table_name(context)
    if context.aws_util().dynamodb_check_table_exists(name, True):
        return
    context.aws_util().dynamodb_create_table(
        create_table_request={
            'TableName': name,
            'AttributeDefinitions': [
                {'AttributeName': 'instance_type', 'AttributeType': 'S'}
            ],
            'KeySchema': [{'AttributeName': 'instance_type', 'KeyType': 'HASH'}],
            'BillingMode': 'PAY_PER_REQUEST',
        },
        wait=True,
    )


def level(score: Optional[int]) -> Optional[str]:
    if score is None:
        return None
    if score >= 7:
        return AVAILABLE
    if score >= 4:
        return LIMITED
    return UNAVAILABLE


def is_gpu(instance_type: str) -> bool:
    return bool(GPU_FAMILY.match(instance_type))


def allowed(instance_type: str, allow: Iterable[str], deny: Iterable[str]) -> bool:
    family = instance_type.split('.')[0]
    deny = set(deny)
    if instance_type in deny or family in deny:
        return False
    allow = set(allow)
    return instance_type in allow or family in allow


def size_rank(instance_type: str) -> float:
    """medium < large < xlarge < 2xlarge ...; metal last"""
    size = instance_type.split('.', 1)[1] if '.' in instance_type else ''
    if size == 'medium':
        return 0.5
    if size == 'large':
        return 1
    match = re.fullmatch(r'(\d*)xlarge', size)
    if match:
        return 2 * int(match.group(1) or 1)
    return 10_000


def requests_to_make(
    offered: Iterable[str],
    allow: Iterable[str],
    deny: Iterable[str],
    first: Iterable[str] = (),
) -> List[Tuple[List[str], List[str]]]:
    """
    (sizes the reading is stored for, instance types asked about) per EC2 call, in a stable order
    so each pass repeats one set. EC2 allows about 50 distinct requests per account a day, so
    every family is scored in bands of three adjacent sizes (small, middle, large ...; the last
    band overlaps when the count is not a multiple of three) and each size reads its own band;
    only bands holding a size that can be picked are asked about. a GPU family with fewer than
    three sizes is asked about as it is; any other family needs three, so one with fewer is not
    checked. families matching `first` (the desktop allow list) come before the rest, so a pass
    cut short by the cap leaves out queue-only types, not desktop sizes.
    """
    allow, deny, first = list(allow), list(deny), list(first)
    offered = sorted(
        {t for t in offered if 'metal' not in t and '.' in t},
        key=lambda t: (t.split('.')[0], size_rank(t)),
    )
    wanted = [t for t in offered if allowed(t, allow, deny)]
    wanted_set = set(wanted)
    first_families = {t.split('.')[0] for t in wanted if allowed(t, first, deny)}
    families = sorted(
        {t.split('.')[0] for t in wanted},
        key=lambda f: (f not in first_families, not is_gpu(f), f),
    )
    requests = []
    for family in families:
        if not is_gpu(family):
            # a Spot score says little about On-Demand CPU capacity (c7i read 1 while On-Demand
            # c7i launched fine); CPU types read their own launches instead
            continue
        sizes = [t for t in offered if t.split('.')[0] == family]
        if len(sizes) < 3:
            if is_gpu(family):
                requests.append((sizes, sizes))
            continue
        for i in range(0, len(sizes), 3):
            band = sizes[i : i + 3] if i + 3 <= len(sizes) else sizes[-3:]
            if any(t in wanted_set for t in band) and (band, band) not in requests:
                requests.append((band, band))
    return requests


def reading_for(
    readings: Dict[str, Dict], instance_type: Optional[str]
) -> Optional[Dict]:
    """a size's own reading; a family's when an older row was stored for the whole family"""
    if not instance_type:
        return None
    return readings.get(instance_type) or readings.get(instance_type.split('.')[0])


def record_check(
    item: Optional[Dict],
    scores_by_zone: Dict[str, Optional[int]],
    now_ms: int,
    usable: Optional[Iterable[str]] = None,
) -> Dict:
    """
    the stored row after one reading: every zone's score, and the day's count of the level of the
    best zone desktops can launch in (usable; every zone when not given)
    """
    item = dict(item or {})
    usable = set(usable) if usable is not None else None
    known = [
        s
        for z, s in scores_by_zone.items()
        if s is not None and (usable is None or z in usable)
    ]
    best = level(max(known)) if known else None
    day = datetime.fromtimestamp(now_ms / 1000, tz=timezone.utc).strftime('%Y-%m-%d')
    days = {k: dict(v) for k, v in (item.get('days') or {}).items()}
    if best is not None:
        counts = days.setdefault(day, {})
        counts[best] = int(counts.get(best, 0)) + 1
    item['days'] = {k: days[k] for k in sorted(days)[-HISTORY_DAYS:]}
    item['scores'] = {
        zone: score for zone, score in scores_by_zone.items() if score is not None
    }
    item['checked_on'] = now_ms
    item['scored_on'] = now_ms
    return item


# a Spot reading older than this is shown as not checked, so a pass that stopped cannot leave a
# stale badge behind (the 7-day history keeps it)
STALE_MS = 2 * 60 * 60 * 1000
# a launch result counts as the reading for this long
OUTCOME_TTL_MS = 6 * 60 * 60 * 1000


def record_launch_result(
    item: Optional[Dict], zone: str, started: bool, now_ms: int
) -> Dict:
    """
    the stored row after a real launch: whether it started, per zone, for types EC2 does not
    score (the HPC families have no Spot market). counted into the day like a reading.
    """
    item = dict(item or {})
    outcomes = {k: dict(v) for k, v in (item.get('outcomes') or {}).items()}
    outcomes[zone] = {'started': started, 'at': now_ms}
    item['outcomes'] = outcomes
    lvl = AVAILABLE if started else UNAVAILABLE
    day = datetime.fromtimestamp(now_ms / 1000, tz=timezone.utc).strftime('%Y-%m-%d')
    days = {k: dict(v) for k, v in (item.get('days') or {}).items()}
    counts = days.setdefault(day, {})
    counts[lvl] = int(counts.get(lvl, 0)) + 1
    item['days'] = {k: days[k] for k in sorted(days)[-HISTORY_DAYS:]}
    item['checked_on'] = now_ms
    item['launched_on'] = now_ms
    return item


def _recent_launches(item: Dict, now_ms: int) -> Dict[str, bool]:
    """zone -> whether the latest launch there in the last 6 hours started"""
    return {
        zone: bool(outcome.get('started'))
        for zone, outcome in (item.get('outcomes') or {}).items()
        if now_ms - int(outcome.get('at') or 0) <= OUTCOME_TTL_MS
    }


def summarize(
    item: Dict, usable: Optional[Iterable[str]] = None, now_ms: Optional[int] = None
) -> Dict:
    """
    what the portal shows: the level of the best zone instances can launch in, every zone's level
    in the region, when, and the week. a real On-Demand launch in the last 6 hours outranks the
    Spot score in its zone; a Spot score older than 2 hours is not shown.
    """
    now_ms = now_ms or Utils.current_time_ms()
    scored_on = int(item.get('scored_on') or item.get('checked_on') or 0)
    scores = {zone: int(score) for zone, score in (item.get('scores') or {}).items()}
    if now_ms - scored_on > STALE_MS:
        scores = {}
    launches = _recent_launches(item, now_ms)
    for zone, started in launches.items():
        scores[zone] = 10 if started else 1
    usable = set(usable) if usable is not None else set(scores)
    best = [score for zone, score in scores.items() if zone in usable]
    return {
        'level': level(max(best)) if best else None,
        # a real launch came up; without it the level is only the Spot score's guess
        'confirmed': any(ok for zone, ok in launches.items() if zone in usable),
        'confirmed_zones': sorted(zone for zone, ok in launches.items() if ok),
        'zones': {zone: level(score) for zone, score in sorted(scores.items())},
        'checked_on': int(item.get('checked_on') or 0),
        'days': {
            d: {k: int(v) for k, v in c.items()}
            for d, c in (item.get('days') or {}).items()
        },
    }


def catalog_rows(
    allow: Iterable[str],
    deny: Iterable[str],
    readings: Dict[str, Dict],
    offered: Optional[Set[str]],
    previous_generation: Set[str],
    in_use: Dict[str, int],
) -> List[Dict]:
    """
    one row per allow or deny entry (a family or one size) for the admin catalog: offered here,
    previous generation, desktops on it, its readings' current level and 7 days of daily levels.
    a family's day level is the level its sizes read most often that day.
    """

    def matches(entry: str, instance_type: str) -> bool:
        return instance_type == entry or (
            '.' not in entry and instance_type.split('.')[0] == entry
        )

    allow, deny = list(dict.fromkeys(allow)), list(dict.fromkeys(deny))
    rows = []
    for entry in allow + [d for d in deny if d not in allow]:
        # GPU readings are per size, other families' per family: a one-size entry reads its family's
        sized = [
            r
            for key, r in readings.items()
            if matches(entry, key) or ('.' in entry and key == entry.split('.')[0])
        ]
        days: Dict[str, Dict[str, int]] = {}
        for reading in sized:
            for day, counts in (reading.get('days') or {}).items():
                for lvl, n in counts.items():
                    days.setdefault(day, {})[lvl] = days.get(day, {}).get(lvl, 0) + int(
                        n
                    )
        levels = [r['level'] for r in sized if r.get('level')]
        rows.append(
            {
                'entry': entry,
                'scope': 'size' if '.' in entry else 'family',
                # a size under a denied family is off too, and only the family entry turns it back on
                'disabled': entry in deny or entry.split('.')[0] in deny,
                'disabled_by_family': entry not in deny
                and '.' in entry
                and entry.split('.')[0] in deny,
                # None when the region's offerings could not be read
                'offered': None
                if offered is None
                else any(matches(entry, t) for t in offered),
                'previous_generation': entry.split('.')[0] in previous_generation,
                'in_use': sum(n for t, n in in_use.items() if matches(entry, t)),
                'gpu': is_gpu(entry),
                'level': max(levels, key=levels.count) if levels else None,
                'days': [
                    {'day': d, 'level': max(c, key=c.get)}
                    for d, c in sorted(days.items())[-HISTORY_DAYS:]
                ],
            }
        )
    return rows


class InstanceAvailability:
    """
    polls, stores and reads readings for one module's table. a module says which types it
    serves (allow_deny), where its instances launch (launch_subnets) and its config prefix.
    """

    config_prefix = ''

    def allow_deny(self) -> Tuple[List[str], List[str]]:
        raise NotImplementedError

    def launch_key(self, instance_type: str) -> str:
        """the row a launch result is kept in: the size"""
        return instance_type

    def record_launch(
        self, instance_type: Optional[str], zone: Optional[str], started: bool
    ):
        """a real On-Demand launch or start: came up, or refused for capacity. never raises."""
        try:
            if Utils.is_empty(instance_type) or Utils.is_empty(zone):
                return
            key = self.launch_key(instance_type)
            stored = self.table().get_item(Key={'instance_type': key}).get('Item')
            item = record_launch_result(stored, zone, started, Utils.current_time_ms())
            item['instance_type'] = key
            self.table().put_item(Item=item)
            self._cache_until = 0
        except Exception as e:
            self._logger.debug(f'launch result not recorded: {e}')

    def first(self) -> List[str]:
        """types and families scored before the rest when the cap cuts a pass short"""
        return []

    def launch_subnets(self) -> List[str]:
        return list(
            self.context.config().get_list(
                'cluster.network.private_subnets', required=True
            )
        )

    def __init__(self, context, ec2_client=None, table=None):
        self.context = context
        self._ec2 = ec2_client
        self._table = table
        self._logger = context.logger('instance-availability')
        self._next_poll = 0.0

    def ec2(self):
        if self._ec2 is None:
            self._ec2 = self.context.aws().ec2()
        return self._ec2

    def table_name(self) -> str:
        return table_name(self.context)

    def table(self):
        if self._table is None:
            self._table = self.context.aws().dynamodb_table().Table(self.table_name())
        return self._table

    def enabled(self) -> bool:
        return self.context.config().get_bool(
            f'{self.config_prefix}.enabled', default=True
        )

    def desktop_zones(self) -> Dict[str, str]:
        """zone id -> zone name for the subnets instances launch in (kept for the process)"""
        if getattr(self, '_desktop_zones', None) is not None:
            return self._desktop_zones
        subnets = self.launch_subnets()
        result = self.ec2().describe_subnets(SubnetIds=list(subnets))
        self._desktop_zones = {
            s['AvailabilityZoneId']: s['AvailabilityZone']
            for s in result.get('Subnets', [])
        }
        return self._desktop_zones

    def region_zones(self) -> Dict[str, str]:
        """zone id -> zone name for every zone in the region: the readings cover them all"""
        result = self.ec2().describe_availability_zones(
            Filters=[{'Name': 'zone-type', 'Values': ['availability-zone']}]
        )
        return {
            z['ZoneId']: z['ZoneName']
            for z in result.get('AvailabilityZones', [])
            if z.get('State') == 'available'
        }

    def offered(self) -> Set[str]:
        types = set()
        for page in (
            self.ec2()
            .get_paginator('describe_instance_type_offerings')
            .paginate(LocationType='region')
        ):
            types.update(
                o['InstanceType'] for o in page.get('InstanceTypeOfferings', [])
            )
        return types

    def maybe_poll(self):
        """called each minute by the leader loop; polls once per interval"""
        if time.monotonic() < self._next_poll or not self.enabled():
            return
        interval = self.context.config().get_int(
            f'{self.config_prefix}.interval_seconds', default=DEFAULT_INTERVAL_SECONDS
        )
        self._next_poll = time.monotonic() + max(interval, 600)
        self.poll()

    def poll(self, now_ms: Optional[int] = None) -> int:
        allow, deny = self.allow_deny()
        requests = requests_to_make(self.offered(), allow, deny, self.first())
        cap = self.context.config().get_int(
            f'{self.config_prefix}.max_bands', default=MAX_REQUESTS_PER_PASS
        )
        refused: List[str] = []
        if len(requests) > cap:
            skipped = sorted(
                {t.split('.')[0] for sizes, _ in requests[cap:] for t in sizes}
            )
            self._logger.warning(
                f'availability not checked for {len(requests) - cap} size bands '
                f'(EC2 allows about 50 request shapes a day): {", ".join(skipped)}'
            )
            requests = requests[:cap]
        zones = self.region_zones()
        usable = set(self.desktop_zones().values())
        region = self.context.aws().aws_region()
        checked = 0
        for sizes, instance_types in requests:
            key = sizes[0] if len(sizes) == 1 else f'{sizes[0]}..{sizes[-1]}'
            try:
                response = self.ec2().get_spot_placement_scores(
                    InstanceTypes=instance_types,
                    TargetCapacity=1,
                    SingleAvailabilityZone=True,
                    RegionNames=[region],
                )
            except Exception as e:
                code = getattr(e, 'response', {}).get('Error', {}).get('Code', '')
                if code == 'InvalidParameterValue':
                    # EC2 does not score some types at all (g4ad, for one): no reading for
                    # this one, the rest of the pass goes on
                    self._logger.info(
                        f'no availability score for {key}: {" ".join(str(e).splitlines())}'
                    )
                    continue
                if code == 'MaxConfigLimitExceeded':
                    # a request shape not asked about in the last 24 hours, past EC2's daily
                    # cap: the shapes already asked about today still answer, so go on
                    refused.append(key)
                    continue
                # throttled or refused: keep what is stored and try the rest next pass
                self._logger.warning(
                    f'availability check stopped at {key}: {" ".join(str(e).splitlines())}'
                )
                break
            by_id = {
                s.get('AvailabilityZoneId'): s.get('Score')
                for s in response.get('SpotPlacementScores', [])
            }
            scores = {name: by_id.get(zone_id) for zone_id, name in zones.items()}
            for size in sizes:
                stored = self.table().get_item(Key={'instance_type': size}).get('Item')
                item = record_check(
                    stored, scores, now_ms or Utils.current_time_ms(), usable
                )
                item['instance_type'] = size
                self.table().put_item(Item=item)
            checked += 1
        if refused:
            self._logger.warning(
                f'availability not checked for {len(refused)} size bands EC2 refused as new '
                f'request shapes past its daily cap (MaxConfigLimitExceeded): {", ".join(refused)}'
            )
        self._logger.info(
            f'availability checked for {checked} of {len(requests)} GPU sizes and size bands'
        )
        return checked

    def cached(self) -> Dict[str, Dict]:
        """
        all(), at most a minute old: the size lists call it on every form open. never raises: a
        table that cannot be read (no scheduler module, or not created yet after an upgrade) is
        no readings, and a reading is only ever a hint.
        """
        now = time.monotonic()
        if getattr(self, '_cache_until', 0) < now:
            try:
                readings = self.all()
            except Exception as e:
                self._logger.warning(
                    f'availability not shown: {" ".join(str(e).splitlines())}'
                )
                readings = {}
            self._cache, self._cache_until = readings, now + 60
        return self._cache

    def zone_of_subnet(self, subnet_id: Optional[str]) -> Optional[str]:
        """
        the zone name a desktop sits in (a stopped desktop keeps its subnet, so its zone). only the
        cluster's desktop subnets are looked up: the id arrives in a request.
        """
        if Utils.is_empty(subnet_id):
            return None
        if getattr(self, '_subnet_zones', None) is None:
            result = self.ec2().describe_subnets(SubnetIds=self.launch_subnets())
            self._subnet_zones = {
                s['SubnetId']: s['AvailabilityZone'] for s in result.get('Subnets', [])
            }
        return self._subnet_zones.get(subnet_id)

    def zone_of(
        self, subnet_id: Optional[str] = None, instance_id: Optional[str] = None
    ) -> Optional[str]:
        """
        the zone a desktop sits in. the server record keeps no subnet, so an existing desktop is
        found by its instance; only one in the cluster's desktop subnets counts (the id arrives in
        a request). an instance never changes zone, so its zone is kept for the process.
        """
        zone = self.zone_of_subnet(subnet_id)
        if zone or Utils.is_empty(instance_id):
            return zone
        known = self.__dict__.setdefault('_instance_zones', {})
        if instance_id not in known:
            result = self.ec2().describe_instances(InstanceIds=[instance_id])
            subnet = next(
                (
                    i.get('SubnetId')
                    for r in result.get('Reservations', [])
                    for i in r.get('Instances', [])
                ),
                None,
            )
            zone = self.zone_of_subnet(subnet)
            if zone is None:
                return None
            known[instance_id] = zone
        return known[instance_id]

    def record_outcome(
        self,
        action: str,
        instance_type: Optional[str],
        outcome: str,
        subnet_id: Optional[str] = None,
        zone: Optional[str] = None,
        instance_id: Optional[str] = None,
    ):
        """
        one line per launch or start attempt with the reading shown for it at the time, so the
        levels can be checked against what actually happened (On-Demand, not the Spot they score).
        never raises: it is bookkeeping on the launch path.
        """
        try:
            if not instance_type:
                return
            zone = zone or self.zone_of(subnet_id, instance_id)
            reading = reading_for(self.cached(), instance_type) or {}
            shown = (reading.get('zones') or {}).get(zone) if zone else None
            self._logger.info(
                f'capacity_outcome action={action} instance_type={instance_type} zone={zone} '
                f'outcome={outcome} zone_level={shown} best_level={reading.get("level")}'
            )
            if outcome == 'started' or 'Capacity' in outcome:
                self.record_launch(instance_type, zone, outcome == 'started')
        except Exception as e:
            self._logger.debug(f'capacity outcome not recorded: {e}')

    def annotate(self, listing: List[Dict], zone: Optional[str] = None) -> List[Dict]:
        """
        copies of the instance type entries with IdeaAvailability added where a reading exists;
        with a zone, desktop_zone names it so the portal reads that zone's level
        """
        readings = self.cached()
        result = []
        for entry in listing:
            reading = reading_for(readings, entry.get('InstanceType'))
            if reading is None:
                result.append(entry)
                continue
            result.append(
                dict(
                    entry,
                    IdeaAvailability=dict(reading, desktop_zone=zone)
                    if zone
                    else reading,
                )
            )
        return result

    def all(self) -> Dict[str, Dict]:
        items, kwargs = [], {}
        while True:
            page = self.table().scan(**kwargs)
            items.extend(page.get('Items', []))
            if 'LastEvaluatedKey' not in page:
                break
            kwargs['ExclusiveStartKey'] = page['LastEvaluatedKey']
        usable = set(self.desktop_zones().values())
        return {i['instance_type']: summarize(i, usable) for i in items}
