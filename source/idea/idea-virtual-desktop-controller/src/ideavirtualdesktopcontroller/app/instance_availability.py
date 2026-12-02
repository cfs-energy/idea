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
GPU desktop capacity hints from EC2 Spot placement scores.

The leader asks EC2 every 30 minutes how likely one instance of each allowed GPU size is to be
placed in each desktop zone (a score of 1 to 10), and keeps the latest scores plus 7 days of
daily counts per size. Desktops launch On-Demand, so a score is a hint and never blocks a launch.
EC2 scores a single instance type only for GPU families (G, P), so other types are not checked;
and it may refuse new request shapes in a 24-hour window, so each pass repeats the same requests.
"""

import re
import time
from datetime import datetime, timezone
from typing import Dict, Iterable, List, Optional, Set

from ideasdk.utils import Utils

TABLE_SUFFIX = 'instance-availability'
CONFIG_PREFIX = 'virtual-desktop-controller.dcv_session.instance_availability'
DEFAULT_INTERVAL_SECONDS = 30 * 60
# shortcut: one EC2 call per size each pass, capped; split passes if a cluster ever allows more
MAX_TYPES_PER_PASS = 60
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


def types_to_check(
    offered: Iterable[str], allow: Iterable[str], deny: Iterable[str]
) -> List[str]:
    """every allowed GPU size the region offers, in a stable order so each pass repeats one set"""
    allow, deny = list(allow), list(deny)
    return sorted(t for t in set(offered) if is_gpu(t) and allowed(t, allow, deny))[
        :MAX_TYPES_PER_PASS
    ]


def record_check(
    item: Optional[Dict], scores_by_zone: Dict[str, Optional[int]], now_ms: int
) -> Dict:
    """the stored row after one reading: latest scores, and the day's count of the best zone's level"""
    item = dict(item or {})
    known = [s for s in scores_by_zone.values() if s is not None]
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
    return item


def summarize(item: Dict) -> Dict:
    """what the portal shows: the best zone's level, each zone's level, when, and the week"""
    scores = {zone: int(score) for zone, score in (item.get('scores') or {}).items()}
    return {
        'level': level(max(scores.values())) if scores else None,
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
    offered: Set[str],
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
        sized = [r for t, r in readings.items() if matches(entry, t)]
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
                'disabled': entry in deny,
                'offered': any(matches(entry, t) for t in offered),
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

    def table(self):
        if self._table is None:
            self._table = (
                self.context.aws().dynamodb_table().Table(table_name(self.context))
            )
        return self._table

    def enabled(self) -> bool:
        return self.context.config().get_bool(f'{CONFIG_PREFIX}.enabled', default=True)

    def desktop_zones(self) -> Dict[str, str]:
        """zone id -> zone name for the subnets desktops launch in"""
        subnets = self.context.config().get_list(
            'vdc.dcv_session.network.private_subnets', default=[]
        )
        if Utils.is_empty(subnets):
            subnets = self.context.config().get_list(
                'cluster.network.private_subnets', required=True
            )
        result = self.ec2().describe_subnets(SubnetIds=list(subnets))
        return {
            s['AvailabilityZoneId']: s['AvailabilityZone']
            for s in result.get('Subnets', [])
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
            f'{CONFIG_PREFIX}.interval_seconds', default=DEFAULT_INTERVAL_SECONDS
        )
        self._next_poll = time.monotonic() + max(interval, 600)
        self.poll()

    def poll(self, now_ms: Optional[int] = None) -> int:
        allow = self.context.config().get_list(
            'virtual-desktop-controller.dcv_session.instance_types.allow', default=[]
        )
        deny = self.context.config().get_list(
            'virtual-desktop-controller.dcv_session.instance_types.deny', default=[]
        )
        types = types_to_check(self.offered(), allow, deny)
        zones = self.desktop_zones()
        region = self.context.aws().aws_region()
        checked = 0
        for instance_type in types:
            try:
                response = self.ec2().get_spot_placement_scores(
                    InstanceTypes=[instance_type],
                    TargetCapacity=1,
                    SingleAvailabilityZone=True,
                    RegionNames=[region],
                )
            except Exception as e:
                # throttled or refused: keep what is stored and try the rest next pass
                self._logger.warning(
                    f'availability check stopped at {instance_type}: {" ".join(str(e).splitlines())}'
                )
                break
            by_id = {
                s.get('AvailabilityZoneId'): s.get('Score')
                for s in response.get('SpotPlacementScores', [])
            }
            scores = {name: by_id.get(zone_id) for zone_id, name in zones.items()}
            stored = (
                self.table().get_item(Key={'instance_type': instance_type}).get('Item')
            )
            item = record_check(stored, scores, now_ms or Utils.current_time_ms())
            item['instance_type'] = instance_type
            self.table().put_item(Item=item)
            checked += 1
        self._logger.info(
            f'availability checked for {checked} of {len(types)} GPU desktop sizes'
        )
        return checked

    def cached(self) -> Dict[str, Dict]:
        """all(), at most a minute old: the size lists call it on every form open"""
        now = time.monotonic()
        if getattr(self, '_cache_until', 0) < now:
            self._cache, self._cache_until = self.all(), now + 60
        return self._cache

    def zone_of_subnet(self, subnet_id: Optional[str]) -> Optional[str]:
        """
        the zone name a desktop sits in (a stopped desktop keeps its subnet, so its zone). only the
        cluster's desktop subnets are looked up: the id arrives in a request.
        """
        if Utils.is_empty(subnet_id):
            return None
        if getattr(self, '_subnet_zones', None) is None:
            subnets = self.context.config().get_list(
                'vdc.dcv_session.network.private_subnets', default=[]
            )
            subnets = subnets or self.context.config().get_list(
                'cluster.network.private_subnets', required=True
            )
            result = self.ec2().describe_subnets(SubnetIds=list(subnets))
            self._subnet_zones = {
                s['SubnetId']: s['AvailabilityZone'] for s in result.get('Subnets', [])
            }
        return self._subnet_zones.get(subnet_id)

    def record_outcome(
        self,
        action: str,
        instance_type: Optional[str],
        outcome: str,
        subnet_id: Optional[str] = None,
        zone: Optional[str] = None,
    ):
        """
        one line per GPU launch or start attempt with the reading shown for it at the time, so the
        levels can be checked against what actually happened (On-Demand, not the Spot they score).
        never raises: it is bookkeeping on the launch path.
        """
        try:
            if not instance_type or not is_gpu(instance_type):
                return
            zone = zone or self.zone_of_subnet(subnet_id)
            reading = self.cached().get(instance_type) or {}
            shown = (reading.get('zones') or {}).get(zone) if zone else None
            self._logger.info(
                f'capacity_outcome action={action} instance_type={instance_type} zone={zone} '
                f'outcome={outcome} zone_level={shown} best_level={reading.get("level")}'
            )
        except Exception as e:
            self._logger.debug(f'capacity outcome not recorded: {e}')

    def annotate(self, listing: List[Dict], zone: Optional[str] = None) -> List[Dict]:
        """
        copies of the instance type entries with IdeaAvailability added where a reading exists;
        with a zone, desktop_zone names it so the portal reads that zone's level
        """
        try:
            readings = self.cached()
        except Exception as e:
            self._logger.warning(
                f'availability not shown: {" ".join(str(e).splitlines())}'
            )
            return listing
        result = []
        for entry in listing:
            reading = readings.get(entry.get('InstanceType'))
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
        return {i['instance_type']: summarize(i) for i in items}
