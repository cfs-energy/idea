"""each zone's answer from AWS reaches the person who is waiting for the desktop, and only them"""

import copy
import logging
from types import SimpleNamespace

import botocore.exceptions
import pytest
from ideadatamodel import exceptions
from ideavirtualdesktopcontroller.app.sessions import launch_progress as lp

from test_session_launch_failure import (
    FailingEC2Client,
    build_controller_utils,
    build_session,
    launch_config,
)


class Table:
    def __init__(self):
        self.rows, self.writes = {}, []

    def put_item(self, Item):
        self.rows[Item['username']] = copy.deepcopy(Item)
        self.writes.append([zone['status'] for zone in Item['zones']])

    def get_item(self, Key, ConsistentRead):
        row = self.rows.get(Key['username'])
        return {'Item': copy.deepcopy(row)} if row else {}


def watched(table):
    dynamodb = SimpleNamespace(Table=lambda _name: table)
    return SimpleNamespace(
        cluster_name=lambda: 'idea-test',
        module_id=lambda: 'vdc',
        logger=logging.getLogger,
        aws=lambda: SimpleNamespace(dynamodb_table=lambda: dynamodb),
    )


def launch(table, ec2):
    utils = build_controller_utils(launch_config(['subnet-1', 'subnet-2', 'subnet-3']))
    utils.ec2_client = ec2
    utils._build_userdata = lambda session: 'userdata'
    utils.context.instance_availability = SimpleNamespace(
        zone_of_subnet=lambda subnet: f'us-east-2{"abc"[int(subnet[-1]) - 1]}',
        record_outcome=lambda *a, **k: None,
    )
    progress = lp.LaunchProgress(watched(table), 'ana', 'launch-1')
    return utils.provision_dcv_host_for_session(
        build_session('g7e.2xlarge'), progress=progress
    )


class SecondZoneEC2:
    def run_instances(self, **kwargs):
        if kwargs['NetworkInterfaces'][0]['SubnetId'] == 'subnet-1':
            raise botocore.exceptions.ClientError(
                {'Error': {'Code': 'InsufficientInstanceCapacity', 'Message': 'none'}},
                'RunInstances',
            )
        return {'Instances': [{'InstanceId': 'i-1'}]}


def test_every_zone_is_shown_as_it_is_tried_and_refused():
    table = Table()
    with pytest.raises(exceptions.SocaException) as raised:
        launch(table, FailingEC2Client('InsufficientInstanceCapacity'))
    assert table.writes == [
        ['trying', 'waiting', 'waiting'],
        ['no-capacity', 'waiting', 'waiting'],
        ['no-capacity', 'trying', 'waiting'],
        ['no-capacity', 'no-capacity', 'waiting'],
        ['no-capacity', 'no-capacity', 'trying'],
        ['no-capacity', 'no-capacity', 'no-capacity'],
    ]
    assert 'tried all 3 zones' in raised.value.message
    assert 'administrator cannot fix it' in raised.value.message


def test_a_later_zone_that_has_one_is_shown_as_started():
    table = Table()
    launch(table, SecondZoneEC2())
    assert table.writes[-1] == ['no-capacity', 'started', 'waiting']
    assert lp.read(watched(table), 'ana', 'launch-1')[1] == {
        'zone': 'us-east-2b',
        'status': 'started',
    }


def test_only_the_same_person_and_launch_can_be_read():
    table = Table()
    launch(table, SecondZoneEC2())
    assert lp.read(watched(table), 'ben', 'launch-1') == []
    assert lp.read(watched(table), 'ana', 'launch-0') == []
    assert lp.read(watched(table), 'ana', None) == []


def test_a_table_that_cannot_be_written_does_not_stop_a_launch():
    table = Table()
    table.put_item = lambda Item: (_ for _ in ()).throw(RuntimeError('denied'))
    assert launch(table, SecondZoneEC2())['Instances'][0]['InstanceId'] == 'i-1'
