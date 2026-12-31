"""
Desktop image pipeline: every row transition (queued -> resolving -> building -> checking
-> test_launching -> promoting -> current, and failed / waiting_capacity / pinned /
unsupported), resume after a restart, capacity backoff, waves, the promote gate, cleanup
protection, the release and monthly triggers, rollback hold, pins and RefreshImages.
EC2, the builder and the test launch are stubs; nothing here talks to AWS.
"""

from datetime import datetime, timedelta, timezone
import time
from unittest.mock import Mock
from zoneinfo import ZoneInfo

from pathlib import Path

import pytest
from botocore.exceptions import ClientError

from ideadatamodel import (
    ImageBuildRecord,
    ImageBuildTrigger,
    ImageCheck,
    ImageKind,
    ImageRefreshSchedule,
    ImageRowFilter,
    ImageRowKey,
    RefreshImagesRequest,
    SocaListingPayload,
    SocaMemory,
    SocaMemoryUnit,
    VirtualDesktopGPU,
    VirtualDesktopSoftwareStack,
    exceptions,
)
from ideasdk.aws.image_builds import ImageNotValidated
from ideavirtualdesktopcontroller.app.sessions.image_validation import CapacityWait
from ideavirtualdesktopcontroller.app.software_stacks import image_pipeline as module
from ideavirtualdesktopcontroller.app.software_stacks.image_pipeline import (
    BAKED_RELEASE_KEY,
    LAST_RUN_KEY,
    DesktopImagePipeline,
)
from image_fakes import FakeRecords

VERSION = '26.10.1'
T0 = datetime(2026, 10, 2, 12, 0, tzinfo=timezone.utc)


class FakeConfig:
    def __init__(self, values=None):
        self.values = dict(values or {})
        self.db = Mock()

    def get_real_key(self, key, module_id=None):
        return key.replace('virtual-desktop-controller.', 'vdc.', 1)

    def get_config(self, key, default=None):
        prefix = self.get_real_key(key) + '.'
        found = {
            k[len(prefix) :]: v for k, v in self.values.items() if k.startswith(prefix)
        }
        return found or default

    def get_int(self, key, default=None):
        return self.values.get(self.get_real_key(key), default)

    def get_string(self, key, default=None, required=False):
        return self.values.get(self.get_real_key(key), default)

    def put(self, key, value):
        self.values[key] = value

    def is_module_enabled(self, name):
        return name == 'virtual-desktop-controller'

    def get_module_id(self, name):
        return 'vdc'


class FakePages:
    def __init__(self, pages):
        self.pages = pages

    def paginate(self, **kwargs):
        return self.pages(**kwargs)


class FakeDynamodb:
    """raw table items for referenced_images; a table named in `broken` cannot be read"""

    def __init__(self):
        self.tables = {}
        self.broken = set()

    def get_paginator(self, name):
        def scan(TableName):
            if TableName in self.broken:
                raise RuntimeError(f'cannot scan {TableName}')
            return [{'Items': self.tables.get(TableName, [])}]

        return FakePages(scan)


class FakeEc2:
    def __init__(self):
        self.meta = Mock(region_name='us-east-2')
        self.images = {}
        self.instances = []
        self.deregistered = []
        self.deleted_snapshots = []
        self.terminated = []
        self.stopped = []
        # launch template name -> image id of its one version
        self.launch_templates = {}

    def get_paginator(self, name):
        if name == 'describe_instances':
            return FakePages(lambda **kwargs: [self.describe_instances(**kwargs)])
        if name == 'describe_launch_templates':
            return FakePages(
                lambda **kwargs: [
                    {
                        'LaunchTemplates': [
                            {'LaunchTemplateId': n, 'LaunchTemplateName': n}
                            for n in self.launch_templates
                        ]
                    }
                ]
            )
        return FakePages(
            lambda LaunchTemplateId: [
                {
                    'LaunchTemplateVersions': [
                        {
                            'VersionNumber': 1,
                            'LaunchTemplateData': {
                                'ImageId': self.launch_templates[LaunchTemplateId]
                            },
                        }
                    ]
                }
            ]
        )

    def add_image(
        self, image_id, name='idea-dcv-host-rocky9-v1', snapshot=None, state='available'
    ):
        self.images[image_id] = {
            'ImageId': image_id,
            'Name': name,
            'State': state,
            'Architecture': 'x86_64',
            'BlockDeviceMappings': [
                {'Ebs': {'SnapshotId': snapshot or f'snap-{image_id}'}}
            ],
        }

    def describe_images(self, ImageIds=None, Owners=None, Filters=None):
        if ImageIds:
            return {'Images': [self.images[i] for i in ImageIds if i in self.images]}
        images = list(self.images.values())
        for f in Filters or []:
            if f['Name'] == 'name':
                pattern = f['Values'][0]
                images = [
                    i
                    for i in images
                    if (
                        i['Name'].startswith(pattern[:-1])
                        if pattern.endswith('*')
                        else i['Name'] == pattern
                    )
                ]
            if f['Name'] == 'block-device-mapping.snapshot-id':
                images = [
                    i
                    for i in images
                    if any(
                        m['Ebs']['SnapshotId'] in f['Values']
                        for m in i['BlockDeviceMappings']
                    )
                ]
        return {'Images': images}

    def describe_instances(self, Filters=None, InstanceIds=None):
        found = self.instances
        for f in Filters or []:
            if f['Name'] == 'image-id':
                found = [i for i in found if i.get('ImageId') in f['Values']]
            if f['Name'] == 'tag-key':
                found = [i for i in found if f['Values'][0] in tags_of(i)]
            if f['Name'].startswith('tag:'):
                key = f['Name'][len('tag:') :]
                found = [i for i in found if tags_of(i).get(key) in f['Values']]
        return {'Reservations': [{'Instances': found}]}

    def deregister_image(self, ImageId):
        self.deregistered.append(ImageId)
        self.images.pop(ImageId, None)

    def delete_snapshot(self, SnapshotId):
        self.deleted_snapshots.append(SnapshotId)

    def terminate_instances(self, InstanceIds):
        self.terminated.extend(InstanceIds)

    def stop_instances(self, InstanceIds):
        self.stopped.extend(InstanceIds)

    def create_tags(self, **kwargs):
        pass


def tags_of(instance):
    return {tag['Key']: tag['Value'] for tag in instance.get('Tags', [])}


class FakeStackDb:
    def __init__(self, stacks, config):
        self.stacks = {s.stack_id: s for s in stacks}
        self.config = config
        self.updated = []

    def get_base_software_stack_config(self):
        return self.config

    def list_all_from_db(self, request):
        return SocaListingPayload(
            listing=[s.model_copy(deep=True) for s in self.stacks.values()]
        )

    def get(self, stack_id, base_os):
        stack = self.stacks.get(stack_id)
        return stack.model_copy(deep=True) if stack else None

    def update(self, stack):
        self.stacks[stack.stack_id] = stack
        self.updated.append(stack.stack_id)
        return stack

    def raise_min_storage(self, stack, observed):
        from ideavirtualdesktopcontroller.app.software_stacks.constants import (
            BASE_STACK_MIN_STORAGE_GB,
        )

        stored = self.stacks.get(stack.stack_id)
        if (
            stored is None
            or stored.min_storage is None
            or observed is None
            or stored.min_storage.gb() != observed.gb()
            or stored.min_storage.unit != observed.unit
        ):
            return None
        stored.min_storage = SocaMemory(
            value=BASE_STACK_MIN_STORAGE_GB, unit=SocaMemoryUnit.GB
        )
        self.updated.append(stack.stack_id)
        return stored

    def repoint_image(self, stack, old_ami_id, ami_id, base_ami_id=None):
        stored = self.stacks.get(stack.stack_id)
        if stored is None or stored.image_pinned or stored.ami_id != old_ami_id:
            return None
        stored = stored.model_copy(deep=True)
        stored.ami_id = ami_id
        if base_ami_id:
            stored.base_ami_id = base_ami_id
        return self.update(stored)


class FakeTester:
    def __init__(self):
        self.result = [
            ImageCheck(name='ready_gate', ok=True, detail='READY in 200 s', seconds=200)
        ]
        self.launched = []
        self.reaped = 0

    def test_launch(self, record, base_stack, settings):
        self.launched.append((record.image_id, base_stack.stack_id))
        if isinstance(self.result, Exception):
            raise self.result
        return self.result

    def reap(self, settings, older_than):
        self.reaped += 1
        return []


def base_stack(
    base_os,
    arch='x86-64',
    ami='ami-old',
    gpu=None,
    suffix='base',
    pinned=None,
    enabled=None,
    allow_sunset_os=None,
):
    return VirtualDesktopSoftwareStack(
        stack_id=f'ss-base-{base_os}-{arch}-{suffix}',
        base_os=base_os,
        ami_id=ami,
        base_ami_id='ami-stockold',
        gpu=gpu or VirtualDesktopGPU.NO_GPU,
        image_pinned=pinned,
        enabled=enabled,
        allow_sunset_os=allow_sunset_os,
    )


class Harness:
    def __init__(self, stacks=None, config=None, settings=None):
        stacks = stacks if stacks is not None else [base_stack('rocky9')]
        base_config = {}
        for stack in stacks:
            if stack.stack_id.endswith('-base'):
                body = stack.stack_id[len('ss-base-') : -len('-base')]
                base_os, _, arch = body.partition('-')
                base_config.setdefault(base_os, {})[arch] = {}
        self.ec2 = FakeEc2()
        self.config = FakeConfig(
            {
                BAKED_RELEASE_KEY.replace(
                    'virtual-desktop-controller.', 'vdc.'
                ): VERSION,
                **(config or {}),
            }
        )
        for key, value in (settings or {}).items():
            self.config.values[f'vdc.software_stacks.image_pipeline.{key}'] = value
        context = Mock()
        context.config.return_value = self.config
        context.aws.return_value.ec2.return_value = self.ec2
        self.dynamodb = FakeDynamodb()
        context.aws.return_value.dynamodb.return_value = self.dynamodb
        context.is_leader.return_value = True
        context.cluster_name.return_value = 'idea-test'
        context.module_id.return_value = 'vdc'
        context.cluster_timezone.return_value = 'America/Chicago'
        self.context = context
        self.stack_db = FakeStackDb(stacks, base_config)
        self.records = FakeRecords()
        self.tester = FakeTester()
        self.pipeline = DesktopImagePipeline(
            context,
            self.stack_db,
            Mock(),
            tester=self.tester,
            records=self.records,
            version=VERSION,
        )
        self.pipeline.host = 'leader'

    def row(self, base_os='rocky9', arch='x86_64', variant=None):
        return self.records.get(base_os, arch, variant)


class FakeBuilder:
    """the DcvHostImageBuilder handshake: before_snapshot with the tag, then 'complete' or a failure"""

    status = 'complete'
    image_id = 'ami-new'
    error = None
    made = []

    def __init__(
        self,
        context,
        base_ami,
        base_os,
        ami_name=None,
        instance_type=None,
        ebs_volume_size=None,
        force=False,
        before_snapshot=None,
        image_tags=None,
        fallback_instance_type=None,
    ):
        self.before_snapshot = before_snapshot
        self.ami_name = ami_name
        self.image_tags = dict(image_tags or {})
        FakeBuilder.made.append(
            {
                'base_ami': base_ami,
                'instance_type': instance_type,
                'fallback_instance_type': fallback_instance_type,
                'ebs_volume_size': ebs_volume_size,
                'tags': self.image_tags,
                'ami_name': ami_name,
            }
        )

    def get_ami_full_name(self):
        return f'{self.ami_name}-v10022026-120000-abcd'

    def get_bootstrap_dir(self):
        return str(Path(__file__).resolve().parents[2] / 'idea-bootstrap')

    def build(self, progress):
        if FakeBuilder.error:
            raise FakeBuilder.error
        progress({'instance_id': 'i-builder'})
        self.before_snapshot('i-builder', FakeBuilder.status)
        if FakeBuilder.status != 'complete':
            raise exceptions.general_exception(
                f'the in-bake check {FakeBuilder.status.split(":")[1]} failed'
            )
        return FakeBuilder.image_id


IN_BAKE = [ImageCheck(name='kernel_default', ok=True, detail='6.1', seconds=1)]


@pytest.fixture(autouse=True)
def stubs(monkeypatch):
    FakeBuilder.status, FakeBuilder.error, FakeBuilder.made = 'complete', None, []
    monkeypatch.setattr(module, 'DcvHostImageBuilder', FakeBuilder)
    monkeypatch.setattr(
        module,
        'read_in_bake_checks',
        lambda context, instance_id, windows: (VERSION, list(IN_BAKE)),
    )
    monkeypatch.setattr(
        module,
        'resolve_stock_image',
        lambda ec2, base_os, arch, logger: {
            'ImageId': f'ami-stock-{base_os}',
            'Architecture': arch,
        },
    )
    monkeypatch.setattr(module.time, 'sleep', lambda s: None)


def queue_and_run(h, key=None):
    request = (
        RefreshImagesRequest(rows=[key]) if key else RefreshImagesRequest(all=True)
    )
    h.pipeline.refresh(request, 'admin')
    h.ec2.add_image('ami-new', name='idea-dcv-host-rocky9-v10022026-120000-abcd')
    h.pipeline.tick(now=T0, blocking=True)


# transitions


def test_a_row_runs_every_step_and_promotes_a_validated_image():
    h = Harness(
        [
            base_stack('rocky9'),
            base_stack('rocky9', suffix='dcv'),
            VirtualDesktopSoftwareStack(
                stack_id='custom-1', base_os='rocky9', ami_id='ami-old'
            ),
        ]
    )
    seen = []
    real_save = h.pipeline._save

    def spy(record, **expected):
        seen.append(record.status)
        real_save(record, **expected)

    h.pipeline._save = spy
    queue_and_run(h)

    row = h.row()
    order = list(dict.fromkeys(seen))
    assert order == [
        'resolving',
        'building',
        'checking',
        'test_launching',
        'promoting',
        'current',
    ]
    assert row.status == 'current'
    # the image the row's stacks ran before (stock here) never validated: no rollback target
    assert (row.current_image_id, row.previous_image_id) == ('ami-new', None)
    assert row.source_ami == 'ami-stock-rocky9' and row.release == VERSION
    assert row.validated_on is not None and row.promoted_on is not None
    assert [c.name for c in row.checks] == ['kernel_default', 'ready_gate']
    # both ss-base stacks move; the custom stack never does
    assert sorted(h.stack_db.updated) == [
        'ss-base-rocky9-x86-64-base',
        'ss-base-rocky9-x86-64-dcv',
    ]
    assert h.stack_db.stacks['custom-1'].ami_id == 'ami-old'
    assert (
        h.stack_db.stacks['ss-base-rocky9-x86-64-base'].base_ami_id
        == 'ami-stock-rocky9'
    )
    assert FakeBuilder.made[0]['tags']['idea:ImagePipeline'] == 'desktop'


def test_a_second_promotion_keeps_the_previous_image():
    h = Harness()
    queue_and_run(h)
    FakeBuilder.image_id = 'ami-newer'
    try:
        h.ec2.add_image('ami-newer', name='idea-dcv-host-rocky9-v2')
        h.pipeline.refresh(RefreshImagesRequest(all=True, force=True), 'admin')
        h.pipeline.tick(now=T0, blocking=True)
    finally:
        FakeBuilder.image_id = 'ami-new'
    row = h.row()
    assert (row.current_image_id, row.previous_image_id) == ('ami-newer', 'ami-new')


def test_rollback_after_a_first_promotion_refuses_the_unvalidated_stock_image():
    h = Harness()
    queue_and_run(h)
    h.ec2.add_image('ami-old')
    with pytest.raises(exceptions.SocaException) as exc_info:
        h.pipeline.rollback(
            ImageRowKey(base_os='rocky9', architecture='x86_64'), 'admin'
        )
    assert 'no previous validated image' in exc_info.value.message
    assert h.row().current_image_id == 'ami-new'


def test_a_pin_set_between_the_read_and_the_write_keeps_the_stack():
    """an admin pins the stack after promotion read it: the stack keeps its pin and image"""
    h = Harness()
    real_get = h.stack_db.get

    def get_then_pin(stack_id, base_os):
        fresh = real_get(stack_id, base_os)
        if fresh is not None:
            h.stack_db.stacks[stack_id].image_pinned = True
        return fresh

    h.stack_db.get = get_then_pin
    queue_and_run(h)
    stack = h.stack_db.stacks['ss-base-rocky9-x86-64-base']
    assert stack.image_pinned is True and stack.ami_id == 'ami-old'
    assert h.stack_db.updated == []


def test_a_promotion_that_lost_the_row_leaves_every_stack_alone(monkeypatch):
    """another controller took the row just before the promote write: no stack moves"""
    h = Harness([base_stack('rocky9'), base_stack('rocky9', suffix='dcv')])
    real_gate = module.promote_gate

    def taken_over(record, image_id):
        stored = h.row()
        stored.host = 'other-controller'
        h.records.put(stored)
        return real_gate(record, image_id)

    monkeypatch.setattr(module, 'promote_gate', taken_over)
    queue_and_run(h)

    assert {s.ami_id for s in h.stack_db.stacks.values()} == {'ami-old'}
    assert h.row().current_image_id != 'ami-new'


def test_a_failed_in_bake_check_fails_the_row_with_that_check_and_keeps_the_old_image():
    h = Harness()
    FakeBuilder.status = 'failed:lustre_module'
    queue_and_run(h)
    row = h.row()
    assert row.status == 'failed'
    assert 'lustre_module' in row.error
    assert row.current_image_id == 'ami-old'
    assert h.stack_db.updated == []
    assert h.tester.launched == []


def test_any_failing_in_bake_result_fails_even_with_a_complete_tag(monkeypatch):
    h = Harness()
    monkeypatch.setattr(
        module,
        'read_in_bake_checks',
        lambda *a: (
            VERSION,
            [
                ImageCheck(
                    name='dcv_installed',
                    ok=False,
                    detail='dcvserver missing',
                    seconds=0,
                )
            ],
        ),
    )
    queue_and_run(h)
    assert h.row().status == 'failed'
    assert 'dcv_installed' in h.row().error


def test_a_stale_bootstrap_release_fails_the_bake(monkeypatch):
    h = Harness()
    monkeypatch.setattr(
        module, 'read_in_bake_checks', lambda *a: ('26.10.0', list(IN_BAKE))
    )
    queue_and_run(h)
    assert 'the 26.10.0 bootstrap' in h.row().error


def test_unreadable_in_bake_results_fail_the_bake(monkeypatch):
    h = Harness()

    def boom(*a):
        raise RuntimeError('InvocationDoesNotExist')

    monkeypatch.setattr(module, 'read_in_bake_checks', boom)
    queue_and_run(h)
    assert h.row().status == 'failed'
    assert 'unreadable' in h.row().error


def test_a_failed_test_launch_blocks_promotion():
    h = Harness()
    h.tester.result = [
        ImageCheck(
            name='ready_gate', ok=False, detail='not READY within 300 s', seconds=300
        )
    ]
    queue_and_run(h)
    row = h.row()
    assert row.status == 'failed'
    assert row.error.startswith('ready_gate: not READY within 300 s')
    assert row.validated_on is None
    assert row.current_image_id == 'ami-old'
    assert h.stack_db.updated == []


def test_govcloud_rocky_rows_are_unsupported_and_windows_rows_bake():
    h = Harness([base_stack('rocky9'), base_stack('windows2022')])
    h.ec2.meta = Mock(region_name='us-gov-west-1')
    results = {
        r.row.base_os: r
        for r in h.pipeline.refresh(RefreshImagesRequest(all=True), 'admin')
    }
    assert results['windows2022'].outcome == 'queued'
    assert results['rocky9'].outcome == 'unsupported'
    assert h.row().error.startswith('Not available in this partition')


# the promote gate on the pipeline path


def test_promotion_refuses_a_candidate_that_never_validated():
    h = Harness()
    record = ImageBuildRecord(
        base_os='rocky9',
        architecture='x86_64',
        status='promoting',
        image_id='ami-new',
        host='leader',
        started_on=T0,
    )
    h.records.put(record)
    with pytest.raises(ImageNotValidated):
        h.pipeline._promote(h.row())
    h.pipeline.run(h.row())
    assert h.row().status == 'failed'
    assert h.stack_db.updated == []


# capacity and waves


def test_no_capacity_waits_and_retries_from_the_step_it_reached():
    h = Harness()
    h.tester.result = CapacityWait(
        'InsufficientInstanceCapacity: no g4dn in us-east-2a'
    )
    queue_and_run(h)
    row = h.row()
    assert row.status == 'waiting_capacity'
    assert row.retry_after > T0
    assert row.attempts == 1
    assert 'InsufficientInstanceCapacity' in row.error

    h.tester.result = [ImageCheck(name='ready_gate', ok=True, detail='ok', seconds=1)]
    h.pipeline.tick(now=row.retry_after - timedelta(seconds=1), blocking=True)
    assert h.row().status == 'waiting_capacity'
    built = len(FakeBuilder.made)
    h.pipeline.tick(now=row.retry_after + timedelta(seconds=1), blocking=True)
    assert h.row().status == 'current'
    assert len(FakeBuilder.made) == built  # resumed at the test launch, no rebake


def test_a_builder_capacity_refusal_waits_too():
    h = Harness()
    FakeBuilder.error = RuntimeError(
        'An error occurred (VcpuLimitExceeded) when calling RunInstances'
    )
    queue_and_run(h)
    assert h.row().status == 'waiting_capacity'
    assert h.row().image_id is None


def test_capacity_gives_up_after_the_last_backoff():
    h = Harness()
    h.records.put(
        ImageBuildRecord(
            base_os='rocky9',
            architecture='x86_64',
            status='test_launching',
            image_id='ami-new',
            host='leader',
            attempts=4,
        )
    )
    h.tester.result = CapacityWait('InsufficientInstanceCapacity')
    h.ec2.add_image('ami-new')
    h.pipeline.run(h.row())
    assert h.row().status == 'failed'
    assert 'no EC2 capacity after 5 tries' in h.row().error


def test_queued_rows_start_in_waves_of_max_concurrent_bakes(monkeypatch):
    stacks = [
        base_stack(os) for os in ('rocky8', 'rocky9', 'rhel8', 'rhel9', 'ubuntu2204')
    ]
    h = Harness(stacks, settings={'max_concurrent_bakes': 2})
    started = []
    monkeypatch.setattr(
        h.pipeline,
        '_start',
        lambda record, blocking: started.append(record.base_os) or True,
    )
    results = h.pipeline.refresh(RefreshImagesRequest(all=True), 'admin')
    assert {r.outcome for r in results} == {'queued'}
    h.pipeline.tick(now=T0)
    assert len(started) == 2
    # two rows are mid-bake: the next tick starts nothing more
    for base_os in started:
        record = h.row(base_os)
        record.status = 'building'
        h.records.put(record)
    monkeypatch.setattr(h.pipeline, '_alive', lambda record: True)
    started.clear()
    h.pipeline.tick(now=T0)
    assert started == []


# resume after a restart


def test_a_restart_with_the_candidate_built_resumes_at_the_test_launch():
    h = Harness()
    h.records.put(
        ImageBuildRecord(
            base_os='rocky9',
            architecture='x86_64',
            status='building',
            host='dead-task',
            ami_name='idea-dcv-host-rocky9-v1',
            instance_id='i-builder',
            started_on=T0,
            release=VERSION,
        )
    )
    h.ec2.add_image('ami-built', name='idea-dcv-host-rocky9-v1')
    h.pipeline._start = lambda record, blocking: True
    h.pipeline.tick(now=T0)
    row = h.row()
    assert row.status == 'test_launching'
    assert row.image_id == 'ami-built'
    assert h.ec2.stopped == []


def test_a_resumed_row_terminates_its_builder_once_the_image_is_available():
    # the bake that would have terminated it died with the old controller
    h = Harness()
    h.records.put(
        ImageBuildRecord(
            base_os='rocky9',
            architecture='x86_64',
            status='checking',
            host='dead-task',
            ami_name='idea-dcv-host-rocky9-v1',
            instance_id='i-builder',
            started_on=T0,
            release=VERSION,
        )
    )
    h.ec2.add_image('ami-built', name='idea-dcv-host-rocky9-v1')
    h.pipeline.tick(now=T0, blocking=True)
    assert h.row().status == 'current'
    assert h.ec2.terminated == ['i-builder']
    assert h.ec2.stopped == []


def test_a_restart_before_the_snapshot_removes_the_builder_and_retries_once():
    h = Harness()
    h.ec2.instances = [tagged_builder()]
    h.pipeline._start = lambda record, blocking: True
    for attempt, expected in ((None, 'queued'), (1, 'failed')):
        h.records.put(
            ImageBuildRecord(
                base_os='rocky9',
                architecture='x86_64',
                status='checking',
                host='dead-task',
                ami_name='idea-dcv-host-rocky9-v1',
                instance_id='i-builder',
                attempts=attempt,
                release=VERSION,
                started_on=T0,
            )
        )
        h.pipeline.tick(now=T0)
        assert h.row().status == expected
    assert h.ec2.terminated == ['i-builder', 'i-builder']


def test_a_row_taken_over_by_another_controller_stops_its_old_thread():
    h = Harness()
    record = ImageBuildRecord(
        base_os='rocky9',
        architecture='x86_64',
        status='test_launching',
        image_id='ami-new',
        host='leader',
    )
    h.records.put(record)
    taken = h.row()
    taken.host = 'new-leader'
    h.records.put(taken)
    h.ec2.add_image('ami-new')
    h.pipeline.run(record)
    assert h.row().host == 'new-leader'
    assert h.row().status == 'test_launching'
    assert h.stack_db.updated == []


def test_the_sdk_sweep_keeps_in_flight_rows_for_the_leader():
    from ideasdk.aws.image_builds import ImageBuildRecordsDB
    import socket

    db = ImageBuildRecordsDB(
        Mock(), 'idea-test.vdc.controller.image-builds', kind='desktop'
    )
    db.list_all = lambda: [
        ImageBuildRecord(
            base_os='rocky9',
            architecture='x86_64',
            status='building',
            host=socket.gethostname(),
        )
    ]
    db.put = Mock()
    assert db.sweep_orphans(Mock()) == ['rocky9/x86_64']
    db.put.assert_not_called()


# upgrade: base stacks an administrator customized before stack pins existed


def upgraded_harness():
    """a 26.10.0-shaped cluster: no image_pinned on any stack, a legacy builder row"""
    stacks = [
        base_stack('rocky9', ami='ami-admin'),
        base_stack('rocky8', ami='ami-seeded'),
        base_stack('rhel9', ami='ami-legacy-built'),
        base_stack('rhel8', ami='ami-vendor'),
        base_stack('amazonlinux2023', ami='ami-stockold'),
        base_stack('ubuntu2204', ami='ami-gone'),
        base_stack('ubuntu2404', ami='ami-mine', pinned=True),
    ]
    for stack in stacks:
        stack.image_pinned = stack.image_pinned or None
    h = Harness(stacks)
    h.config.values.pop('vdc.software_stacks.images_baked_release')
    h.stack_db.config['rocky8']['x86-64'] = {
        'us-east-2': [{'ami-id': 'ami-seeded', 'ss-id-suffix': 'base'}]
    }
    # what 26.10.0 left in the image-builds table for a "Use built image" stack
    h.records.put(
        ImageBuildRecord(
            base_os='rhel9',
            architecture='x86_64',
            status='complete',
            image_id='ami-legacy-built',
            update_target=True,
        ).migrated(module.ImageKind.DESKTOP)
    )
    h.ec2.add_image('ami-admin', name='my-golden-rocky9')
    h.ec2.images['ami-admin']['OwnerId'] = '111111111111'
    h.ec2.add_image('ami-vendor', name='RHEL-8.10.0_HVM-x86_64')
    h.ec2.images['ami-vendor']['OwnerId'] = '309956199498'
    return h


def test_upgrade_pins_only_base_stacks_on_an_administrators_image():
    h = upgraded_harness()
    pinned = h.pipeline.pin_customized_base_stacks()
    assert sorted(pinned) == [
        'ss-base-rocky9-x86-64-base',
        'ss-base-ubuntu2204-x86-64-base',
    ]
    stacks = h.stack_db.stacks
    assert stacks['ss-base-rocky9-x86-64-base'].ami_id == 'ami-admin'
    for managed in ('rocky8', 'rhel9', 'rhel8', 'amazonlinux2023'):
        assert not stacks[f'ss-base-{managed}-x86-64-base'].image_pinned, managed
    # idempotent: a second run (every tick until the release settles) changes nothing
    updates = list(h.stack_db.updated)
    assert h.pipeline.pin_customized_base_stacks() == []
    assert h.stack_db.updated == updates


def test_upgrade_pins_before_the_release_bake_can_replace_the_image():
    h = Harness(
        [
            base_stack('rocky9', ami='ami-admin'),
            base_stack('rocky9', suffix='dcv', ami='ami-stockold'),
        ]
    )
    h.stack_db.stacks['ss-base-rocky9-x86-64-base'].image_pinned = None
    h.config.values.pop('vdc.software_stacks.images_baked_release')
    h.ec2.add_image('ami-admin', name='my-golden-rocky9')
    h.ec2.add_image('ami-new', name='idea-dcv-host-rocky9-v10022026-120000-abcd')

    h.pipeline.tick(now=T0, blocking=True)

    assert h.row().current_image_id == 'ami-new'
    admin = h.stack_db.stacks['ss-base-rocky9-x86-64-base']
    assert (admin.ami_id, admin.image_pinned) == ('ami-admin', True)
    assert h.stack_db.stacks['ss-base-rocky9-x86-64-dcv'].ami_id == 'ami-new'


def test_upgrade_pins_nothing_when_ec2_cannot_answer():
    from botocore.exceptions import ClientError

    h = upgraded_harness()

    def throttled(**kwargs):
        raise ClientError({'Error': {'Code': 'RequestLimitExceeded'}}, 'DescribeImages')

    h.ec2.describe_images = throttled
    with pytest.raises(ClientError):
        h.pipeline.tick(now=T0)
    assert not any(
        s.image_pinned
        for s in h.stack_db.stacks.values()
        if s.stack_id != 'ss-base-ubuntu2404-x86-64-base'
    )
    assert h.row('rocky9') is None  # nothing queued either


# cleanup


def test_cleanup_keeps_current_previous_references_and_bakes_in_flight():
    h = Harness(
        [
            base_stack('rocky9', ami='ami-current'),
            VirtualDesktopSoftwareStack(
                stack_id='custom-1', base_os='rocky9', ami_id='ami-custom-ref'
            ),
        ]
    )
    h.records.put(
        ImageBuildRecord(
            base_os='rocky9',
            architecture='x86_64',
            status='current',
            current_image_id='ami-current',
            previous_image_id='ami-previous',
            promoted_on=T0,
        )
    )
    h.records.put(
        ImageBuildRecord(
            base_os='rocky8',
            architecture='x86_64',
            status='building',
            ami_name='idea-dcv-host-rocky8-v9',
        )
    )
    h.records.put(
        ImageBuildRecord(
            base_os='rocky9',
            architecture='x86_64#custom',
            status='complete',
            image_id='ami-custom-build',
        )
    )
    for image_id in (
        'ami-current',
        'ami-previous',
        'ami-custom-ref',
        'ami-custom-build',
        'ami-old1',
        'ami-running',
    ):
        h.ec2.add_image(image_id, name=f'idea-dcv-host-rocky9-{image_id}')
    h.ec2.add_image('ami-baking', name='idea-dcv-host-rocky8-v9')
    h.ec2.add_image(
        'ami-shared', name='idea-dcv-host-rocky9-shared', snapshot='snap-shared'
    )
    h.ec2.add_image(
        'ami-shared2', name='idea-dcv-host-rocky9-shared2', snapshot='snap-shared'
    )
    h.ec2.instances = [{'InstanceId': 'i-desktop', 'ImageId': 'ami-running'}]
    h.records.put(
        ImageBuildRecord(
            base_os='rhel9',
            architecture='x86_64',
            status='current',
            current_image_id='ami-shared2',
            promoted_on=T0,
        )
    )

    removed = h.pipeline._deregister_unreferenced()

    assert sorted(removed) == ['ami-old1', 'ami-shared']
    assert h.ec2.deleted_snapshots == [
        'snap-ami-old1'
    ]  # snap-shared is still ami-shared2's


def test_cleanup_keeps_an_image_a_launch_template_or_setting_names():
    h = Harness([base_stack('rocky9', ami='ami-current')])
    h.records.put(
        ImageBuildRecord(
            base_os='rocky9',
            architecture='x86_64',
            status='current',
            current_image_id='ami-current',
            promoted_on=T0,
        )
    )
    for image_id in ('ami-current', 'ami-template', 'ami-setting', 'ami-old'):
        h.ec2.add_image(image_id, name=f'idea-dcv-host-rocky9-{image_id}')
    h.ec2.launch_templates = {'lt-kept': 'ami-template'}
    h.dynamodb.tables['idea-test.cluster-settings'] = [
        {'key': {'S': 'some.ami'}, 'value': {'S': 'ami-setting'}}
    ]

    assert h.pipeline._deregister_unreferenced() == ['ami-old']
    assert h.ec2.deleted_snapshots == ['snap-ami-old']


def test_cleanup_goes_on_past_an_image_another_pass_already_removed():
    """
    two bakes promoting together each run cleanup: the second still listed the image the
    first had just deregistered, failed on it and logged "image cleanup failed".
    """
    h = Harness([base_stack('rocky9', ami='ami-current')])
    for image_id in ('ami-gone', 'ami-old'):
        h.ec2.add_image(image_id, name=f'idea-dcv-host-rocky9-{image_id}')
    deregister = h.ec2.deregister_image

    def racing(ImageId):
        if ImageId == 'ami-gone':
            raise ClientError(
                {'Error': {'Code': 'InvalidAMIID.Unavailable', 'Message': 'gone'}},
                'DeregisterImage',
            )
        deregister(ImageId)

    h.ec2.deregister_image = racing
    h.pipeline._logger = Mock()
    h.pipeline.cleanup()
    assert h.ec2.deregistered == ['ami-old']
    # the other pass owns the first image's snapshots
    assert h.ec2.deleted_snapshots == ['snap-ami-old']
    h.pipeline._logger.error.assert_not_called()


def test_cleanup_still_reports_an_image_it_could_not_deregister():
    h = Harness([base_stack('rocky9', ami='ami-current')])
    h.ec2.add_image('ami-old', name='idea-dcv-host-rocky9-ami-old')
    h.ec2.deregister_image = Mock(
        side_effect=ClientError(
            {'Error': {'Code': 'UnauthorizedOperation', 'Message': 'no'}},
            'DeregisterImage',
        )
    )
    with pytest.raises(ClientError):
        h.pipeline._deregister_unreferenced()


def test_cleanup_deletes_nothing_when_a_reference_cannot_be_read():
    h = Harness([base_stack('rocky9', ami='ami-current')])
    h.ec2.add_image('ami-old', name='idea-dcv-host-rocky9-ami-old')
    h.dynamodb.broken.add('idea-test.cluster-settings')

    with pytest.raises(RuntimeError):
        h.pipeline._deregister_unreferenced()
    assert h.ec2.deregistered == []


def test_cleanup_sweeps_legacy_images_with_the_setting_and_bakes_in_flight(monkeypatch):
    h = Harness(config={'vdc.images.legacy_cleanup_min_age_days': 45})
    h.records.put(
        ImageBuildRecord(
            base_os='rocky8',
            architecture='x86_64',
            status='building',
            ami_name='idea-dcv-host-rocky8-v9',
        )
    )
    calls = []
    monkeypatch.setattr(
        module,
        'deregister_legacy_images',
        lambda context, days, baking, logger: calls.append((days, baking)),
    )
    h.pipeline.cleanup()
    assert calls == [(45, {'idea-dcv-host-rocky8-v9'})]
    h.config.values.pop('vdc.images.legacy_cleanup_min_age_days')
    h.pipeline.cleanup()
    assert calls[-1][0] == 30


def test_cleanup_reaps_leftover_builders_but_not_a_running_bake():
    h = Harness()
    old = T0 - timedelta(hours=3)
    h.records.put(
        ImageBuildRecord(
            base_os='rocky9',
            architecture='x86_64',
            status='building',
            instance_id='i-busy',
        )
    )
    h.ec2.instances = [
        tagged_builder('i-busy', launched=old),
        tagged_builder('i-left', launched=old),
        tagged_builder('i-young', launched=datetime.now(tz=timezone.utc)),
    ]
    assert h.pipeline._reap_builders() == ['i-left']


def test_the_builder_sweep_leaves_another_clusters_builder_alone():
    h = Harness()
    old = T0 - timedelta(hours=3)
    h.ec2.instances = [
        tagged_builder('i-ours', launched=old),
        tagged_builder('i-theirs', cluster='idea-other', launched=old),
    ]
    assert h.pipeline._reap_builders() == ['i-ours']
    assert h.ec2.terminated == ['i-ours']


# triggers


def test_the_release_trigger_queues_rows_from_older_releases_and_settles_once_all_are_terminal():
    h = Harness(
        [base_stack('rocky9'), base_stack('rocky8'), base_stack('rhel9')],
        config={'vdc.software_stacks.images_baked_release': '26.10.0'},
    )
    h.records.put(
        ImageBuildRecord(
            base_os='rocky8', architecture='x86_64', status='current', release=VERSION
        )
    )
    h.records.put(
        ImageBuildRecord(
            base_os='rhel9',
            architecture='x86_64',
            status='current',
            release='26.10.0',
            pinned=True,
        )
    )
    h.pipeline._start = lambda record, blocking: True

    h.pipeline.tick(now=T0)

    assert h.row('rocky9').status == 'queued' and h.row('rocky9').trigger == 'release'
    assert h.row('rocky8').status == 'current'
    assert h.row('rhel9').status == 'current'
    assert h.config.values['vdc.software_stacks.images_baked_release'] == '26.10.0'

    record = h.row('rocky9')
    record.status = 'failed'
    h.records.put(record)
    h.pipeline.tick(now=T0)
    assert h.config.values['vdc.software_stacks.images_baked_release'] == VERSION
    assert h.row('rocky9').status == 'failed'  # a failure is not retried by the trigger


def test_the_schedule_runs_on_the_first_sunday_at_two_in_cluster_time():
    tz = ZoneInfo('America/Chicago')
    schedule = ImageRefreshSchedule()
    assert schedule.next_run_after(datetime(2026, 10, 2, tzinfo=tz)) == datetime(
        2026, 10, 4, 2, tzinfo=tz
    )
    assert schedule.next_run_after(datetime(2026, 10, 4, 2, tzinfo=tz)) == datetime(
        2026, 11, 1, 2, tzinfo=tz
    )
    assert (
        ImageRefreshSchedule(enabled=False).next_run_after(
            datetime(2026, 10, 2, tzinfo=tz)
        )
        is None
    )


def monthly_harness(last_run):
    h = Harness(
        [base_stack('rocky9'), base_stack('rocky8', allow_sunset_os=True)],
        config={
            LAST_RUN_KEY.replace('virtual-desktop-controller.', 'vdc.'): int(
                last_run.timestamp() * 1000
            )
        },
    )
    for base_os in ('rocky9', 'rocky8'):
        h.records.put(
            ImageBuildRecord(
                base_os=base_os,
                architecture='x86_64',
                status='current',
                release=VERSION,
                source_ami=f'ami-stock-{base_os}',
                current_image_id='ami-x',
                promoted_on=T0,
            )
        )
    h.pipeline._start = lambda record, blocking: True
    return h


def test_the_monthly_check_rebakes_every_row_with_an_unchanged_base_and_release():
    # repositories move between vendor images; only a new bake picks up their fixes
    tz = ZoneInfo('America/Chicago')
    h = monthly_harness(datetime(2026, 9, 6, 2, 5, tzinfo=tz))
    before = datetime(2026, 10, 4, 1, 59, tzinfo=tz)
    h.pipeline.tick(now=before.astimezone(timezone.utc))
    assert h.row('rocky8').status == 'current'  # not due yet (01:59 cluster time)

    due = datetime(2026, 10, 4, 2, 1, tzinfo=tz)
    h.pipeline.tick(now=due.astimezone(timezone.utc))
    for base_os in ('rocky8', 'rocky9'):
        assert h.row(base_os).status == 'queued'
        assert h.row(base_os).trigger == 'monthly'
    assert h.config.values['vdc.software_stacks.image_refresh_last_run_on'] == int(
        due.timestamp() * 1000
    )


def test_the_monthly_check_waits_for_a_bake_in_flight_without_claiming_the_month():
    tz = ZoneInfo('America/Chicago')
    last = datetime(2026, 9, 6, 2, 5, tzinfo=tz)
    h = monthly_harness(last)
    baking = h.row('rocky9')
    baking.status, baking.host = 'test_launching', h.pipeline.host
    baking.started_on = baking.attempt_started_on = T0
    h.records.put(baking)
    due = datetime(2026, 10, 4, 2, 1, tzinfo=tz).astimezone(timezone.utc)
    h.pipeline._monthly_trigger(due)
    assert h.row('rocky8').status == 'current'
    assert h.config.values['vdc.software_stacks.image_refresh_last_run_on'] == int(
        last.timestamp() * 1000
    )
    baking = h.row('rocky9')
    baking.status = 'current'
    h.records.put(baking)
    h.pipeline._monthly_trigger(due)
    assert h.row('rocky8').status == 'queued'


def test_a_monthly_row_waiting_for_a_slot_is_not_on_the_bake_clock():
    # the time limit starts when a row leaves the queue, so baking every row cannot overrun it
    tz = ZoneInfo('America/Chicago')
    h = monthly_harness(datetime(2026, 9, 6, 2, 5, tzinfo=tz))
    due = datetime(2026, 10, 4, 2, 1, tzinfo=tz).astimezone(timezone.utc)
    h.pipeline._monthly_trigger(due)
    queued = h.row('rocky8')
    assert queued.status == 'queued' and queued.attempt_started_on is None
    assert not module.bake_overdue(
        queued, due + timedelta(hours=24), timedelta(hours=2)
    )


def test_the_monthly_check_skips_pinned_and_held_rows():
    tz = ZoneInfo('America/Chicago')
    h = monthly_harness(datetime(2026, 9, 6, 2, 5, tzinfo=tz))
    pinned = h.row('rocky8')
    pinned.pinned = True
    h.records.put(pinned)
    held = h.row('rocky9')
    held.rollback_hold = True
    h.records.put(held)
    due = datetime(2026, 10, 4, 2, 1, tzinfo=tz).astimezone(timezone.utc)
    h.pipeline._monthly_trigger(due)
    assert {h.row(o).status for o in ('rocky8', 'rocky9')} == {'current'}


def test_monthly_and_release_triggers_skip_disabled_and_sunset_stacks_until_override_enabled():
    tz = ZoneInfo('America/Chicago')
    last = datetime(2026, 9, 6, 2, 5, tzinfo=tz)
    due = datetime(2026, 10, 4, 2, 1, tzinfo=tz).astimezone(timezone.utc)
    disabled_stack = base_stack('rhel9', enabled=False)
    sunset_stack = base_stack('rocky8', enabled=True, allow_sunset_os=False)
    active_stack = base_stack('rocky9', enabled=True)

    # Release trigger skips disabled and sunset stacks without override
    rel = Harness(
        [active_stack, disabled_stack, sunset_stack],
        config={
            BAKED_RELEASE_KEY.replace('virtual-desktop-controller.', 'vdc.'): '26.12.0'
        },
    )
    rel.pipeline._start = lambda record, blocking: True
    rel.pipeline._release_trigger()
    assert rel.row('rocky9').status == 'queued'
    assert rel.row('rhel9') is None
    assert rel.row('rocky8') is None

    # Monthly trigger skips disabled and sunset stacks without override
    h = Harness(
        [active_stack, disabled_stack, sunset_stack],
        config={
            LAST_RUN_KEY.replace('virtual-desktop-controller.', 'vdc.'): int(
                last.timestamp() * 1000
            )
        },
    )
    for base_os in ('rocky9', 'rhel9', 'rocky8'):
        h.records.put(
            ImageBuildRecord(
                base_os=base_os,
                architecture='x86_64',
                status='current',
                release=VERSION,
                source_ami=f'ami-stock-{base_os}',
                current_image_id='ami-x',
                promoted_on=T0,
            )
        )
    h.pipeline._start = lambda record, blocking: True
    h.pipeline._monthly_trigger(due)
    assert h.row('rocky9').status == 'queued'
    assert h.row('rhel9').status == 'current'
    assert h.row('rocky8').status == 'current'

    # Turning the override on makes the sunset stack eligible again
    sunset_stack.allow_sunset_os = True
    next_due = datetime(2026, 11, 1, 2, 1, tzinfo=tz).astimezone(timezone.utc)
    h.records.put(
        ImageBuildRecord(
            base_os='rocky9',
            architecture='x86_64',
            status='current',
            release=VERSION,
            source_ami='ami-stock-rocky9',
            current_image_id='ami-x',
            promoted_on=T0,
        )
    )
    h.pipeline._monthly_trigger(next_due)
    assert h.row('rocky8').status == 'queued'
    assert h.row('rocky8').trigger == 'monthly'
    assert h.row('rhel9').status == 'current'


def test_the_monthly_check_runs_once_when_the_settings_copy_lags(monkeypatch):
    tz = ZoneInfo('America/Chicago')
    h = monthly_harness(datetime(2026, 9, 6, 2, 5, tzinfo=tz))
    stored = {'value': h.config.values['vdc.software_stacks.image_refresh_last_run_on']}

    def set_if(key, value, expected):
        if stored['value'] != expected:
            return False
        stored['value'] = value
        return True

    h.config.db.set_config_entry_if.side_effect = set_if
    h.config.put = lambda key, value: None  # this copy never sees the write
    checks = []
    queue = h.pipeline.queue
    monkeypatch.setattr(
        h.pipeline,
        'queue',
        lambda record, trigger, *a, **k: (
            checks.append(record.base_os) or queue(record, trigger, *a, **k)
        ),
    )
    due = datetime(2026, 10, 4, 2, 1, tzinfo=tz).astimezone(timezone.utc)
    h.pipeline.tick(now=due)
    h.pipeline.tick(now=due + timedelta(seconds=15))
    assert sorted(checks) == ['rocky8', 'rocky9']


def test_the_first_tick_starts_the_schedule_clock_and_queues_missing_release_rows():
    h = Harness()
    h.pipeline._start = lambda record, blocking: True
    h.pipeline.tick(now=T0)
    assert h.config.values['vdc.software_stacks.image_refresh_last_run_on'] == int(
        T0.timestamp() * 1000
    )
    assert h.row().status == 'queued'
    assert h.row().trigger == 'release'


# rollback, hold and pins


def promoted_harness():
    h = Harness(
        [
            base_stack('rocky9', ami='ami-cur'),
            base_stack('rocky9', suffix='pinned', ami='ami-cur', pinned=True),
        ]
    )
    h.records.put(
        ImageBuildRecord(
            base_os='rocky9',
            architecture='x86_64',
            status='current',
            release=VERSION,
            current_image_id='ami-cur',
            previous_image_id='ami-prev',
            promoted_on=T0,
        )
    )
    h.ec2.add_image('ami-prev')
    return h


def test_rollback_flips_to_the_previous_image_and_holds_automatic_promotion():
    h = promoted_harness()
    record = h.pipeline.rollback(
        ImageRowKey(base_os='rocky9', architecture='x86_64'), 'admin'
    )
    assert (record.current_image_id, record.previous_image_id) == (
        'ami-prev',
        'ami-cur',
    )
    assert record.rollback_hold is True
    assert h.stack_db.stacks['ss-base-rocky9-x86-64-base'].ami_id == 'ami-prev'
    assert h.stack_db.stacks['ss-base-rocky9-x86-64-pinned'].ami_id == 'ami-cur'

    # the release and monthly triggers skip a held row
    h.config.values['vdc.software_stacks.images_baked_release'] = '26.10.0'
    h.pipeline._start = lambda r, blocking: True
    h.pipeline.tick(now=T0)
    assert h.row().status == 'current'


def test_rollback_works_from_a_row_whose_last_refresh_failed():
    h = promoted_harness()
    record = h.row()
    record.status, record.image_id, record.error = 'failed', 'ami-bad', 'check failed'
    h.records.put(record)
    record = h.pipeline.rollback(
        ImageRowKey(base_os='rocky9', architecture='x86_64'), 'admin'
    )
    assert (record.status, record.current_image_id) == ('current', 'ami-prev')
    assert h.row().error is None


def test_a_held_row_validated_automatically_is_not_promoted_but_a_button_refresh_clears_the_hold():
    h = promoted_harness()
    h.pipeline.rollback(ImageRowKey(base_os='rocky9', architecture='x86_64'), 'admin')
    held = h.row()
    held.status, held.trigger, held.image_id, held.host = (
        'promoting',
        ImageBuildTrigger.MONTHLY,
        'ami-new',
        'leader',
    )
    held.started_on, held.validated_on = T0, T0 + timedelta(hours=1)
    h.records.put(held)
    h.pipeline.run(h.row())
    assert h.row().current_image_id == 'ami-prev'
    assert 'rollback hold' in h.row().error

    queue_and_run(h)
    assert h.row().current_image_id == 'ami-new'
    assert h.row().rollback_hold is False


def test_rollback_needs_a_previous_image_and_a_settled_row():
    h = Harness()
    h.records.put(
        ImageBuildRecord(base_os='rocky9', architecture='x86_64', status='building')
    )
    with pytest.raises(exceptions.SocaException):
        h.pipeline.rollback(
            ImageRowKey(base_os='rocky9', architecture='x86_64'), 'admin'
        )
    h.records.put(
        ImageBuildRecord(
            base_os='rocky9',
            architecture='x86_64',
            status='current',
            current_image_id='ami-cur',
        )
    )
    with pytest.raises(exceptions.SocaException) as exc_info:
        h.pipeline.rollback(
            ImageRowKey(base_os='rocky9', architecture='x86_64'), 'admin'
        )
    assert 'no previous validated image' in exc_info.value.message


def test_a_pinned_row_is_never_baked_or_promoted():
    h = Harness()
    record = h.pipeline.set_pinned(
        ImageRowKey(base_os='rocky9', architecture='x86_64'), True
    )
    assert record.status == 'pinned'
    results = h.pipeline.refresh(RefreshImagesRequest(all=True), 'admin')
    assert results[0].outcome == 'pinned'
    unpinned = h.pipeline.set_pinned(
        ImageRowKey(base_os='rocky9', architecture='x86_64'), False
    )
    assert unpinned.pinned is False


def test_a_pin_set_mid_bake_stops_the_promotion():
    h = Harness()
    h.pipeline.refresh(RefreshImagesRequest(all=True), 'admin')
    real = h.tester.test_launch

    def pin_then_launch(record, base, settings):
        h.pipeline.set_pinned(
            ImageRowKey(base_os='rocky9', architecture='x86_64'), True
        )
        return real(record, base, settings)

    h.tester.test_launch = pin_then_launch
    h.ec2.add_image('ami-new')
    h.pipeline.tick(now=T0, blocking=True)
    row = h.row()
    assert row.status == 'pinned' and row.pinned is True
    assert row.current_image_id == 'ami-old'
    assert h.stack_db.updated == []


# RefreshImages


def test_refresh_takes_exactly_one_selector_and_reports_each_row():
    h = Harness([base_stack('rocky9'), base_stack('ubuntu2204')])
    with pytest.raises(exceptions.SocaException):
        h.pipeline.refresh(RefreshImagesRequest(), 'admin')
    with pytest.raises(exceptions.SocaException):
        h.pipeline.refresh(
            RefreshImagesRequest(all=True, filter=ImageRowFilter()), 'admin'
        )

    results = h.pipeline.refresh(
        RefreshImagesRequest(
            rows=[
                ImageRowKey(base_os='rocky9', architecture='x86_64'),
                ImageRowKey(base_os='ghost', architecture='x86_64'),
            ]
        ),
        'admin',
    )
    assert [(r.row.base_os, r.outcome) for r in results] == [
        ('ghost', 'not_found'),
        ('rocky9', 'queued'),
    ]
    again = h.pipeline.refresh(
        RefreshImagesRequest(filter=ImageRowFilter(base_os_family='rocky')), 'admin'
    )
    assert [(r.row.base_os, r.outcome) for r in again] == [('rocky9', 'in_flight')]
    with pytest.raises(exceptions.SocaException):
        h.pipeline.refresh(
            RefreshImagesRequest(filter=ImageRowFilter(kind='compute')), 'admin'
        )


@pytest.mark.parametrize('base_os', ['rhel10', 'rocky8', 'rocky9', 'rocky10'])
def test_os_without_a_regional_base_stack_is_not_listed_or_queued(base_os):
    h = Harness([base_stack('ubuntu2604')])
    h.stack_db.config[base_os] = {'x86-64': {}, 'arm64': {}}
    h.stack_db.stacks['custom'] = VirtualDesktopSoftwareStack(
        stack_id='custom',
        base_os=base_os,
        architecture='x86_64',
        gpu=VirtualDesktopGPU.NVIDIA,
        ami_id='ami-custom',
    )
    assert [(r.base_os, r.architecture) for r in h.pipeline.list_rows()] == [
        ('ubuntu2604', 'x86_64')
    ]
    results = h.pipeline.refresh(RefreshImagesRequest(all=True), 'admin')
    assert [(r.row.base_os, r.outcome) for r in results] == [('ubuntu2604', 'queued')]
    assert all(r.base_os == 'ubuntu2604' for r in h.pipeline.managed())
    assert any(
        f'Skipping desktop image {base_os} x86_64 cpu: no ss-base stack' in str(call)
        for call in h.pipeline._logger.debug.call_args_list
    )


def test_missing_base_stack_is_checked_per_architecture_and_hides_old_failed_rows():
    h = Harness([base_stack('rocky9')])
    h.stack_db.config['rocky9']['arm64'] = {}
    h.records.put(
        ImageBuildRecord(
            kind=ImageKind.DESKTOP,
            base_os='rocky9',
            architecture='arm64',
            status='failed',
            error='no ss-base stack',
        )
    )
    assert [(r.base_os, r.architecture) for r in h.pipeline.list_rows()] == [
        ('rocky9', 'x86_64')
    ]
    queue_and_run(h)
    assert h.row().status == 'current'
    assert h.row(arch='arm64').status == 'failed'


def test_gpu_rows_exist_only_where_a_gpu_stack_does():
    h = Harness([base_stack('rocky9'), base_stack('ubuntu2204')])
    assert [(r.base_os, r.variant) for r in h.pipeline.list_rows()] == [
        ('rocky9', 'cpu'),
        ('ubuntu2204', 'cpu'),
    ]
    h.stack_db.stacks['gpu-custom'] = VirtualDesktopSoftwareStack(
        stack_id='gpu-custom',
        base_os='rocky9',
        architecture='x86_64',
        gpu=VirtualDesktopGPU.NVIDIA,
        ami_id='ami-g',
    )
    rows = h.pipeline.list_rows(ImageRowFilter(variant='nvidia'))
    assert [(r.base_os, r.architecture, r.variant) for r in rows] == [
        ('rocky9', 'x86_64', 'nvidia')
    ]


def test_a_gpu_row_bakes_on_a_gpu_builder_under_its_own_key():
    h = Harness(
        [
            base_stack('rocky9'),
            base_stack('rocky9', suffix='gpu', gpu=VirtualDesktopGPU.NVIDIA),
        ]
    )
    h.records.put(
        ImageBuildRecord(
            base_os='rocky9', architecture='x86_64', status='current', release=VERSION
        )
    )
    queue_and_run(
        h, ImageRowKey(base_os='rocky9', architecture='x86_64', variant='nvidia')
    )
    gpu = h.row(variant='nvidia')
    assert gpu.status == 'current'
    assert FakeBuilder.made[0]['instance_type'] == 'g4dn.xlarge'
    assert FakeBuilder.made[0]['ami_name'] == 'idea-dcv-host-rocky9-nvidia'
    assert h.stack_db.updated == ['ss-base-rocky9-x86-64-gpu']
    assert h.row().status == 'current'  # the settled CPU row is untouched


def test_the_builder_gets_the_base_stack_root_size_and_the_row_links_its_log_stream():
    from ideadatamodel import SocaMemory, SocaMemoryUnit

    stack = base_stack('rocky9')
    stack.min_storage = SocaMemory(value=20, unit=SocaMemoryUnit.GB)
    h = Harness(stacks=[stack])
    queue_and_run(h)
    # a 20 GB stack bakes at 20. a 40 GB floor made a snapshot desktops cannot launch.
    assert FakeBuilder.made[0]['ebs_volume_size'] == 20
    # the page links the bootstrap_<instance id> stream, console-escaped
    assert h.row().log_link.endswith(
        '#logsV2:log-groups/log-group/$252Fidea-test$252Fvdc$252Fami-builder/log-events/bootstrap_i-builder'
    )
    assert h.row().log_link.startswith('https://us-east-2.console.aws.amazon.com/')


def test_a_stack_without_a_size_uses_the_20_gb_floor():
    h = Harness()
    h.ec2.images['ami-stock-rocky9'] = _stock_image(8)
    queue_and_run(h)
    assert FakeBuilder.made[0]['ebs_volume_size'] == 20


def _stock_image(volume_gb, root='/dev/sda1', extra=None):
    mappings = list(extra or [])
    mappings.append(
        {
            'DeviceName': root,
            'Ebs': {'VolumeSize': volume_gb, 'SnapshotId': 'snap-root'},
        }
    )
    return {
        'ImageId': 'ami-stock-rocky9',
        'Name': 'Rocky-8',
        'State': 'available',
        'Architecture': 'x86_64',
        'RootDeviceName': root,
        'BlockDeviceMappings': mappings,
    }


def test_a_10_gb_base_stack_bakes_at_the_20_gb_floor():
    from ideadatamodel import SocaMemory, SocaMemoryUnit

    stack = base_stack('rocky9')
    stack.min_storage = SocaMemory(value=10, unit=SocaMemoryUnit.GB)
    h = Harness(stacks=[stack])
    queue_and_run(h)
    # the base-stack floor raises 10 to 20. there is no separate 40 GB bake floor.
    assert FakeBuilder.made[0]['ebs_volume_size'] == 20


def test_an_ami_root_above_the_stack_floor_sets_the_builder():
    from ideadatamodel import SocaMemory, SocaMemoryUnit

    stack = base_stack('rocky9')
    stack.min_storage = SocaMemory(value=10, unit=SocaMemoryUnit.GB)
    h = Harness(stacks=[stack])
    # a data disk listed first must not hide the root. 30 is above the 20 GB floor.
    h.ec2.images['ami-stock-rocky9'] = _stock_image(
        30, extra=[{'DeviceName': '/dev/sdb', 'Ebs': {'VolumeSize': 8}}]
    )
    queue_and_run(h)
    assert FakeBuilder.made[0]['ebs_volume_size'] == 30


def test_a_100_gb_stack_keeps_100_gb():
    from ideadatamodel import SocaMemory, SocaMemoryUnit

    stack = base_stack('rocky9')
    stack.min_storage = SocaMemory(value=100, unit=SocaMemoryUnit.GB)
    h = Harness(stacks=[stack])
    h.ec2.images['ami-stock-rocky9'] = _stock_image(11)
    queue_and_run(h)
    assert FakeBuilder.made[0]['ebs_volume_size'] == 100


def test_the_base_ami_root_sets_the_builder_when_it_is_largest():
    from ideadatamodel import SocaMemory, SocaMemoryUnit

    stack = base_stack('rocky9')
    stack.min_storage = SocaMemory(value=10, unit=SocaMemoryUnit.GB)
    h = Harness(stacks=[stack])
    h.ec2.images['ami-stock-rocky9'] = _stock_image(
        80, extra=[{'DeviceName': '/dev/sdb', 'Ebs': {'VolumeSize': 8}}]
    )
    queue_and_run(h)
    assert FakeBuilder.made[0]['ebs_volume_size'] == 80


def test_a_failed_in_bake_check_reports_its_detail_and_builder(monkeypatch):
    h = Harness()
    FakeBuilder.status = 'failed:bootstrap'
    monkeypatch.setattr(
        module,
        'read_in_bake_checks',
        lambda *a: (
            VERSION,
            [
                ImageCheck(
                    name='bootstrap',
                    ok=False,
                    detail='a command failed: setup: make rpm (exit 2)',
                    seconds=0,
                )
            ],
        ),
    )
    queue_and_run(h)
    assert h.row().status == 'failed'
    assert h.row().error == (
        'in-bake check bootstrap failed on builder i-builder: a command failed: setup: make rpm (exit 2)'
    )


def test_the_stack_table_repoint_is_conditional_on_the_old_image_and_no_pin():
    from unittest.mock import MagicMock

    from botocore.exceptions import ClientError
    from ideavirtualdesktopcontroller.app.software_stacks.virtual_desktop_software_stack_db import (
        VirtualDesktopSoftwareStackDB,
    )

    db = VirtualDesktopSoftwareStackDB.__new__(VirtualDesktopSoftwareStackDB)
    db._table_obj = MagicMock()
    db.trigger_update_event = MagicMock()
    db.convert_db_dict_to_software_stack_object = lambda entry: entry
    stack = base_stack('rocky9', ami='ami-old')
    db._table_obj.update_item.return_value = {'Attributes': {'ami_id': 'ami-new'}}
    assert db.repoint_image(stack, 'ami-old', 'ami-new', 'ami-src') == {
        'ami_id': 'ami-new'
    }
    call = db._table_obj.update_item.call_args.kwargs
    assert 'image_pinned' in call['ExpressionAttributeNames'].values()
    assert call['ExpressionAttributeValues'][':old'] == 'ami-old'
    assert 'projects' not in str(call['UpdateExpression'])
    db._table_obj.update_item.side_effect = ClientError(
        {'Error': {'Code': 'ConditionalCheckFailedException'}}, 'UpdateItem'
    )
    assert db.repoint_image(stack, 'ami-old', 'ami-new') is None


def test_the_storage_floor_write_sets_only_storage_and_skips_a_lost_race():
    from unittest.mock import MagicMock

    from botocore.exceptions import ClientError
    from ideavirtualdesktopcontroller.app.software_stacks.virtual_desktop_software_stack_db import (
        VirtualDesktopSoftwareStackDB,
    )

    db = VirtualDesktopSoftwareStackDB.__new__(VirtualDesktopSoftwareStackDB)
    db._table_obj = MagicMock()
    db.trigger_update_event = MagicMock()
    db.convert_db_dict_to_software_stack_object = lambda entry: entry
    stack = base_stack('rocky9', ami='ami-old')
    stack.min_storage = _gb(10)
    stack.image_pinned = False
    db._table_obj.update_item.return_value = {
        'Attributes': {
            'ami_id': 'ami-old',
            'image_pinned': False,
            'min_storage_value': '20.0',
        }
    }
    assert db.raise_min_storage(stack, _gb(10))['ami_id'] == 'ami-old'
    call = db._table_obj.update_item.call_args.kwargs
    written = set(call['ExpressionAttributeNames'].values())
    assert written == {'base_os', 'min_storage_value', 'min_storage_unit', 'updated_on'}
    assert 'ami_id' not in written and 'image_pinned' not in written
    assert 'attribute_exists' in call['ConditionExpression']
    assert call['ExpressionAttributeValues'][':old_val'] == '10.0'
    assert call['ExpressionAttributeValues'][':old_unit'] == 'gb'
    db.trigger_update_event.assert_called_once()

    db._table_obj.update_item.side_effect = ClientError(
        {'Error': {'Code': 'ConditionalCheckFailedException'}}, 'UpdateItem'
    )
    db.trigger_update_event.reset_mock()
    assert db.raise_min_storage(stack, _gb(10)) is None
    db.trigger_update_event.assert_not_called()


# once a day


def baked_at(h, when, status='current'):
    h.records.put(
        ImageBuildRecord(
            base_os='rocky9',
            architecture='x86_64',
            status=status,
            release=VERSION,
            source_ami='ami-stock-rocky9',
            current_image_id='ami-x',
            started_on=when,
        )
    )


@pytest.mark.parametrize('status', ['current', 'failed'])
def test_a_row_baked_today_is_skipped_until_tomorrow_unless_forced(monkeypatch, status):
    chicago = ZoneInfo('America/Chicago')
    h = Harness()
    baked_at(h, datetime(2026, 10, 3, 0, 30, tzinfo=chicago), status)
    monkeypatch.setattr(
        module, 'now_utc', lambda: datetime(2026, 10, 3, 23, 50, tzinfo=chicago)
    )
    result = h.pipeline.refresh(RefreshImagesRequest(all=True), 'admin')[0]
    assert (result.outcome, h.row().status) == ('baked_today', status)
    assert 'Force rebake' in result.message

    forced = h.pipeline.refresh(RefreshImagesRequest(all=True, force=True), 'admin')
    assert forced[0].outcome == 'queued' and h.row().status == 'queued'

    h = Harness()
    baked_at(h, datetime(2026, 10, 3, 0, 30, tzinfo=chicago), status)
    monkeypatch.setattr(
        module, 'now_utc', lambda: datetime(2026, 10, 4, 0, 5, tzinfo=chicago)
    )
    assert h.pipeline.refresh(RefreshImagesRequest(all=True), 'admin')[0].outcome == (
        'queued'
    )


def test_the_release_and_monthly_triggers_skip_a_row_baked_today(monkeypatch):
    chicago = ZoneInfo('America/Chicago')
    today = datetime(2026, 10, 4, 2, 30, tzinfo=chicago)
    monkeypatch.setattr(module, 'now_utc', lambda: today)
    h = monthly_harness(datetime(2026, 9, 6, 2, 5, tzinfo=chicago))
    monkeypatch.setattr(
        module,
        'resolve_stock_image',
        lambda ec2, base_os, arch, logger: {'ImageId': f'ami-stock-{base_os}-new'},
    )
    rocky9 = h.row('rocky9')
    rocky9.started_on = datetime(2026, 10, 4, 0, 10, tzinfo=chicago)
    h.records.put(rocky9)
    h.pipeline.tick(now=today.astimezone(timezone.utc))
    assert h.row('rocky9').status == 'current'
    assert h.row('rocky8').status == 'queued' and h.row('rocky8').trigger == 'monthly'

    # a new release waits for the next day for the row baked today, and stays unsettled
    h = Harness(config={'vdc.software_stacks.images_baked_release': '26.10.0'})
    baked_at(h, datetime(2026, 10, 4, 0, 10, tzinfo=chicago))
    stale = h.row()
    stale.release = '26.10.0'
    h.records.put(stale)
    h.pipeline._start = lambda record, blocking: True
    h.pipeline.tick(now=today.astimezone(timezone.utc))
    assert h.row().status == 'current'
    assert h.config.values['vdc.software_stacks.images_baked_release'] == '26.10.0'
    tomorrow = datetime(2026, 10, 5, 0, 1, tzinfo=chicago)
    monkeypatch.setattr(module, 'now_utc', lambda: tomorrow)
    h.pipeline.tick(now=tomorrow.astimezone(timezone.utc))
    assert h.row().status == 'queued' and h.row().trigger == 'release'


# base stack root storage floor


def _gb(value):
    return SocaMemory(value=value, unit=SocaMemoryUnit.GB)


def _floor_harness():
    low = base_stack('rocky9')
    low.min_storage = _gb(10)
    low.image_pinned = True
    windows = base_stack('windows2022')
    windows.min_storage = _gb(40)
    custom = VirtualDesktopSoftwareStack(
        stack_id='custom-1',
        base_os='rocky9',
        ami_id='ami-old',
        min_storage=_gb(10),
    )
    return Harness([low, windows, custom])


def test_a_10_gb_base_stack_is_raised_to_20_and_40_stays():
    h = _floor_harness()
    h.pipeline.tick(now=T0)
    raised = h.stack_db.stacks['ss-base-rocky9-x86-64-base']
    assert raised.min_storage.gb() == 20
    # the floor write uses the table layer, so a pin stays a pin
    assert raised.image_pinned is True
    assert h.stack_db.stacks['ss-base-windows2022-x86-64-base'].min_storage.gb() == 40
    assert h.stack_db.updated == ['ss-base-rocky9-x86-64-base']
    h.pipeline._stack_utils.update_software_stack_entry_to_opensearch.assert_not_called()


def test_a_custom_10_gb_stack_stays_10():
    h = _floor_harness()
    h.pipeline.tick(now=T0)
    # the same tick that raises the base stack leaves the custom one alone
    assert h.stack_db.stacks['ss-base-rocky9-x86-64-base'].min_storage.gb() == 20
    assert h.stack_db.stacks['custom-1'].min_storage.gb() == 10
    assert 'custom-1' not in h.stack_db.updated


def test_raising_the_storage_floor_twice_does_not_write_again():
    h = _floor_harness()
    h.pipeline.tick(now=T0)
    h.stack_db.updated.clear()
    h.pipeline._stack_utils.update_software_stack_entry_to_opensearch.reset_mock()
    h.pipeline.tick(now=T0)
    assert h.stack_db.stacks['ss-base-rocky9-x86-64-base'].min_storage.gb() == 20
    assert h.stack_db.updated == []
    h.pipeline._stack_utils.update_software_stack_entry_to_opensearch.assert_not_called()


def test_a_base_stack_lowered_to_10_gb_is_raised_on_the_next_tick():
    h = _floor_harness()
    h.pipeline.tick(now=T0)
    stack_id = 'ss-base-rocky9-x86-64-base'
    h.stack_db.stacks[stack_id].min_storage = _gb(10)
    h.stack_db.updated.clear()
    h.pipeline.tick(now=T0)
    assert h.stack_db.stacks[stack_id].min_storage.gb() == 20
    assert h.stack_db.updated == [stack_id]


def test_an_admin_edit_during_the_floor_raise_survives():
    h = _floor_harness()
    stack_id = 'ss-base-rocky9-x86-64-base'
    h.stack_db.stacks[stack_id].image_pinned = False
    original_get = h.stack_db.get

    def get_then_edit(stack_id, base_os):
        fresh = original_get(stack_id, base_os)
        if stack_id == 'ss-base-rocky9-x86-64-base':
            stored = h.stack_db.stacks[stack_id]
            stored.min_storage = _gb(100)
            stored.ami_id = 'ami-admin'
            stored.image_pinned = True
        return fresh

    h.stack_db.get = get_then_edit
    h.pipeline.tick(now=T0)
    kept = h.stack_db.stacks[stack_id]
    assert kept.min_storage.gb() == 100
    assert kept.ami_id == 'ami-admin'
    assert kept.image_pinned is True
    assert stack_id not in h.stack_db.updated
    h.pipeline._stack_utils.update_software_stack_entry_to_opensearch.assert_not_called()


@pytest.mark.parametrize('upgrade', [False, True])
def test_storage_floor_failure_does_not_stop_tick(monkeypatch, upgrade):
    h = Harness(
        config={'vdc.software_stacks.images_baked_release': 'old'} if upgrade else None
    )
    h.pipeline.refresh(RefreshImagesRequest(all=True), 'admin')
    floor = Mock(side_effect=RuntimeError('throttled'))
    monkeypatch.setattr(h.pipeline, 'raise_base_stack_min_storage', floor)
    adopt = Mock()
    monkeypatch.setattr(h.pipeline, '_adopt', adopt)
    monkeypatch.setattr(h.pipeline, '_start', Mock(return_value=True))
    h.pipeline.tick(now=T0)
    floor.assert_called_once()
    assert adopt.called
    assert 'throttled' in str(h.pipeline._logger.warning.call_args_list)


def test_upgrade_runs_storage_floor_once(monkeypatch):
    h = Harness(config={'vdc.software_stacks.images_baked_release': 'old'})
    floor = Mock()
    monkeypatch.setattr(h.pipeline, 'raise_base_stack_min_storage', floor)
    monkeypatch.setattr(h.pipeline, '_start', Mock(return_value=True))
    h.pipeline.tick(now=T0)
    floor.assert_called_once()


def test_no_matching_base_stack_keeps_builder_floor():
    h = Harness(stacks=[])
    h.ec2.images['ami-stock-rocky9'] = _stock_image(8)
    record = ImageBuildRecord(
        base_os='rocky9', architecture='x86_64', source_ami='ami-stock-rocky9'
    )
    assert h.pipeline._builder_volume_gb(record) == 20


def test_settled_release_seeds_new_os_and_arch_without_requeuing_guarded_rows():
    h = Harness([base_stack('rocky9'), base_stack('rhel9', arch='arm64')])
    h.records.put(
        ImageBuildRecord(
            base_os='rocky9', architecture='x86_64', status='current', release=VERSION
        )
    )
    h.pipeline._release_trigger()
    assert h.row('rhel9', 'arm64').status == 'queued'
    assert h.row('rhel9', 'arm64').trigger == 'release'
    assert h.row('rocky9').status == 'current'

    # Subsequent ticks do not queue an in-flight row again.
    h.pipeline.queue = Mock(wraps=h.pipeline.queue)
    h.pipeline._release_trigger()
    h.pipeline.queue.assert_not_called()


@pytest.mark.parametrize('guard', ['pinned', 'rollback_hold'])
def test_settled_release_preserves_row_guards(guard):
    h = Harness()
    row = ImageBuildRecord(
        base_os='rocky9',
        architecture='x86_64',
        status='current',
        release='older',
        **{guard: True},
    )
    h.records.put(row)
    h.pipeline._release_trigger()
    assert h.row().release == 'older'
    assert h.row().status == 'current'


# the bake time limit


def overdue_row(h, **kwargs):
    return h.records.put(
        ImageBuildRecord(
            kind='desktop',
            base_os='rocky9',
            architecture='x86_64',
            status='test_launching',
            image_id='ami-candidate',
            current_image_id='ami-old',
            release=VERSION,
            host='a-dead-controller',
            started_on=T0 - timedelta(hours=3),
            attempt_started_on=T0 - timedelta(hours=3),
            **kwargs,
        )
    )


@pytest.mark.parametrize(
    'status', ['resolving', 'building', 'checking', 'test_launching']
)
def test_a_row_past_the_limit_with_no_worker_fails_instead_of_resuming(status):
    h = Harness()
    record = overdue_row(h)
    record.status = status
    h.records.put(record)
    h.pipeline.tick(now=T0, blocking=True)
    row = h.row()
    assert row.status == 'failed'
    assert '120 minute limit' in row.error and status in row.error
    assert row.finished_on == T0
    assert row.checks[-1].name == 'time_limit' and row.checks[-1].ok is False
    assert h.tester.launched == []


def test_a_capacity_wait_is_not_on_the_bake_clock():
    h = Harness()
    record = overdue_row(h)
    record.status = 'waiting_capacity'
    record.error = 'waiting for EC2 capacity: none left'
    record.retry_after = T0 + timedelta(hours=1)
    h.records.put(record)
    h.pipeline.tick(now=T0)
    assert h.row().status == 'waiting_capacity'


def test_the_clock_starts_again_when_a_wait_ends():
    # a row waiting to test launch goes straight on, with a full limit to do it in
    h = Harness()
    record = overdue_row(h)
    record.status = 'waiting_capacity'
    record.retry_after = T0 - timedelta(minutes=1)
    h.records.put(record)
    h.pipeline._adopt(record, T0)
    assert h.row().attempt_started_on == T0
    assert not module.bake_overdue(h.row(), T0 + timedelta(hours=1), timedelta(hours=2))
    # one with no image yet goes back through the queue, and starts its clock when it leaves
    h = Harness()
    record = overdue_row(h)
    record.status = 'waiting_capacity'
    record.image_id = None
    record.retry_after = T0 - timedelta(minutes=1)
    h.records.put(record)
    h.pipeline._adopt(record, T0)
    assert h.row().status == 'queued' and h.row().attempt_started_on is None


def test_a_row_with_no_clock_gets_one_and_no_failure():
    # in flight when the release that added the clock arrived, perhaps after hours in the queue
    h = Harness()
    record = overdue_row(h)
    record.attempt_started_on = None
    record.started_on = T0 - timedelta(hours=5)
    h.records.put(record)
    h.pipeline._enforce_time_limit(T0)
    assert h.row().status == 'test_launching'
    assert h.row().attempt_started_on == T0
    # and that clock still ends a bake that is really stuck
    h.pipeline._enforce_time_limit(T0 + timedelta(hours=2, minutes=1))
    assert h.row().status == 'failed'


def test_a_live_worker_past_the_limit_is_fenced_out_and_its_slot_freed():
    h = Harness()
    overdue_row(h)
    stale = h.row()
    stale.host = 'leader'
    hung = Mock(is_alive=lambda: True)
    module._LIVE['rocky9/x86_64'] = hung
    try:
        h.pipeline.tick(now=T0, blocking=True)
        assert h.row().status == 'failed'
        assert module._LIVE.get('rocky9/x86_64') is not hung
        # the worker wakes from its hung mount and tries to write
        stale.status = 'promoting'
        with pytest.raises(module.LostOwnership):
            h.pipeline._save(stale)
        assert h.row().status == 'failed'
    finally:
        module._LIVE.pop('rocky9/x86_64', None)


def test_a_worker_of_an_earlier_attempt_cannot_write_over_a_new_one():
    h = Harness()
    record = overdue_row(h)
    record.host = 'leader'
    h.records.put(record)
    newer = h.row()
    newer.started_on = T0
    h.records.put(newer)
    with pytest.raises(module.LostOwnership):
        h.pipeline._save(record)
    assert h.row().started_on == T0


def test_the_limit_leaves_a_healthy_bake_and_a_queued_row_alone():
    h = Harness()
    record = overdue_row(h)
    # the longest real bake on any cluster took 55 minutes
    record.started_on = record.attempt_started_on = T0 - timedelta(minutes=55)
    record.host = 'leader'
    h.records.put(record)
    module._LIVE['rocky9/x86_64'] = Mock(is_alive=lambda: True)
    try:
        h.pipeline._enforce_time_limit(T0)
    finally:
        module._LIVE.pop('rocky9/x86_64', None)
    assert h.row().status == 'test_launching'
    # days in the queue cost nothing; the clock starts when a slot takes it
    record.status = 'queued'
    record.started_on = T0 - timedelta(days=3)
    record.attempt_started_on = None
    h.records.put(record)
    h.pipeline._enforce_time_limit(T0)
    assert h.row().status == 'queued'


def test_the_limit_counts_from_when_the_row_left_the_queue():
    h = Harness()
    record = overdue_row(h)
    record.started_on = T0 - timedelta(hours=5)
    record.attempt_started_on = T0 - timedelta(minutes=30)
    h.records.put(record)
    h.pipeline._enforce_time_limit(T0)
    assert h.row().status == 'test_launching'
    record.attempt_started_on = T0 - timedelta(hours=2, minutes=1)
    h.records.put(record)
    h.pipeline._enforce_time_limit(T0)
    assert h.row().status == 'failed'


def test_the_limit_is_a_setting():
    h = Harness(settings={'bake_time_limit_minutes': 30})
    record = overdue_row(h)
    record.started_on = record.attempt_started_on = T0 - timedelta(minutes=31)
    h.records.put(record)
    h.pipeline._enforce_time_limit(T0)
    assert h.row().status == 'failed' and '30 minute limit' in h.row().error


def test_a_row_stuck_from_an_earlier_release_fails_and_the_release_bakes_it_again():
    h = Harness()
    record = overdue_row(h)
    record.release = '26.11.1'
    record.started_on = T0 - timedelta(days=2)
    record.attempt_started_on = None
    h.records.put(record)
    h.pipeline._enforce_time_limit(T0)
    assert h.row().status == 'test_launching'
    h.pipeline._enforce_time_limit(T0 + timedelta(hours=2, minutes=1))
    assert h.row().status == 'failed'
    h.pipeline._release_trigger()
    assert h.row().status == 'queued'
    assert h.row().release == VERSION
    assert h.row().attempt_started_on is None


# failing disposes what the bake made


def tagged_builder(
    instance_id='i-builder', module_id='vdc', cluster='idea-test', launched=None
):
    return {
        'InstanceId': instance_id,
        'LaunchTime': launched,
        'Tags': [
            {'Key': 'idea:ImageBuild', 'Value': 'rocky9/x86_64'},
            {'Key': 'idea:ClusterName', 'Value': cluster},
            {'Key': 'idea:ModuleId', 'Value': module_id},
        ],
    }


def failing_row(h, **kwargs):
    return h.records.put(
        ImageBuildRecord(
            base_os='rocky9',
            architecture='x86_64',
            status='checking',
            host='leader',
            started_on=T0,
            instance_id='i-builder',
            **kwargs,
        )
    )


def test_a_failed_bake_terminates_its_builder_now_and_brings_cleanup_forward():
    h = Harness()
    h.ec2.instances = [tagged_builder()]
    record = failing_row(h)
    h.pipeline._last_cleanup = time.monotonic()
    h.pipeline._fail(record, 'in-bake check failed')
    assert h.ec2.terminated == ['i-builder']
    assert time.monotonic() - h.pipeline._last_cleanup > module.CLEANUP_EVERY_SECONDS


@pytest.mark.parametrize(
    'instance',
    [
        {'InstanceId': 'i-builder', 'Tags': []},
        tagged_builder(module_id='another-module'),
        tagged_builder(cluster='another-cluster'),
    ],
)
def test_a_failed_bake_leaves_an_instance_it_cannot_prove_is_its_builder(instance):
    h = Harness()
    h.ec2.instances = [instance]
    h.pipeline._fail(failing_row(h), 'in-bake check failed')
    assert h.ec2.terminated == []


def test_a_worker_fenced_out_of_its_row_disposes_nothing():
    h = Harness()
    h.ec2.instances = [tagged_builder()]
    record = failing_row(h)
    newer = h.row()
    newer.host = 'another-controller'
    h.records.put(newer)
    h.pipeline._fail(record, 'in-bake check failed')
    assert h.ec2.terminated == []


def test_the_time_limit_removes_the_test_launch_and_the_next_cleanup_the_candidate():
    h = Harness([base_stack('rocky9', ami='ami-current')])
    for image_id in ('ami-candidate', 'ami-current', 'ami-previous'):
        h.ec2.add_image(image_id)
    h.ec2.instances = [tagged_builder()]
    h.records.put(
        ImageBuildRecord(
            kind='desktop',
            base_os='rocky9',
            architecture='x86_64',
            status='test_launching',
            image_id='ami-candidate',
            instance_id='i-builder',
            current_image_id='ami-current',
            previous_image_id='ami-previous',
            release=VERSION,
            host='a-dead-controller',
            started_on=T0 - timedelta(hours=3),
            attempt_started_on=T0 - timedelta(hours=3),
        )
    )
    h.tester.discard = Mock()
    h.pipeline._last_cleanup = time.monotonic()
    h.pipeline.tick(now=T0)
    h.tester.discard.assert_called_once()
    assert h.ec2.terminated == ['i-builder']
    assert h.ec2.deregistered == ['ami-candidate']
    assert h.ec2.deleted_snapshots == ['snap-ami-candidate']


def test_the_time_limit_leaves_a_validated_image_being_promoted():
    h = Harness([base_stack('rocky9', ami='ami-current')])
    for image_id in ('ami-candidate', 'ami-current'):
        h.ec2.add_image(image_id)
    h.records.put(
        ImageBuildRecord(
            kind='desktop',
            base_os='rocky9',
            architecture='x86_64',
            status='promoting',
            image_id='ami-candidate',
            current_image_id='ami-current',
            validated_on=T0 - timedelta(minutes=5),
            release=VERSION,
            host='a-dead-controller',
            started_on=T0 - timedelta(hours=3),
            attempt_started_on=T0 - timedelta(hours=3),
        )
    )
    h.pipeline._enforce_time_limit(T0)
    h.pipeline.cleanup()
    assert h.row().status == 'promoting'
    assert h.ec2.deregistered == []


def test_a_discard_that_fails_does_not_stop_the_row_failing():
    h = Harness()
    overdue_row(h)
    h.tester.discard = Mock(side_effect=RuntimeError('no table'))
    h.pipeline._enforce_time_limit(T0)
    assert h.row().status == 'failed'


# a failed bake reaches a person


def alert_lines(h):
    return [
        call.args[0]
        for call in h.pipeline._logger.error.call_args_list
        if call.args[0].startswith('IDEA_IMAGE_BAKE_FAILED desktop ')
    ]


def test_a_bake_that_fails_logs_the_line_the_monitor_matches():
    h = Harness()
    h.pipeline._fail(failing_row(h, release=VERSION), 'in-bake check failed')
    assert alert_lines(h) == [
        f'IDEA_IMAGE_BAKE_FAILED desktop rocky9/x86_64 release {VERSION}: in-bake check failed'
    ]


def test_a_bake_past_the_limit_logs_the_line_the_monitor_matches():
    h = Harness()
    overdue_row(h)
    h.pipeline._enforce_time_limit(T0)
    assert len(alert_lines(h)) == 1 and '120 minute limit' in alert_lines(h)[0]


def test_a_bake_lost_to_two_restarts_logs_the_line_the_monitor_matches():
    h = Harness()
    h.pipeline._start = lambda record, blocking: True
    h.records.put(
        ImageBuildRecord(
            base_os='rocky9',
            architecture='x86_64',
            status='building',
            host='dead-task',
            ami_name='idea-dcv-host-rocky9-v1',
            attempts=1,
            release=VERSION,
            started_on=T0,
        )
    )
    h.pipeline.tick(now=T0)
    assert h.row().status == 'failed'
    assert len(alert_lines(h)) == 1


def test_a_fenced_out_worker_raises_no_alert():
    h = Harness()
    record = failing_row(h)
    newer = h.row()
    newer.host = 'another-controller'
    h.records.put(newer)
    h.pipeline._fail(record, 'in-bake check failed')
    assert alert_lines(h) == []


# a failed bake explains itself


PANIC = 'Likely cause: the operating system crashed while starting (kernel panic).'


def test_a_failing_builder_is_read_before_it_goes_and_the_row_says_why(monkeypatch):
    h = Harness()
    h.ec2.instances = [tagged_builder()]
    seen = []

    def capture(context, logger, host):
        seen.append((host, list(h.ec2.terminated)))
        return PANIC

    monkeypatch.setattr('ideasdk.aws.image_builds.capture_failure', capture)
    h.pipeline._fail(
        failing_row(h, release=VERSION, source_ami='ami-stock'), 'in-bake check failed'
    )
    host, terminated_before = seen[0]
    assert terminated_before == []
    assert h.ec2.terminated == ['i-builder']
    assert host.kind == 'desktop_bake' and host.instance_id == 'i-builder'
    assert (host.os, host.arch, host.ami) == ('rocky9', 'x86_64', 'ami-stock')
    assert host.release == VERSION
    assert host.log_stream == 'bootstrap_i-builder'
    assert h.row().error == f'in-bake check failed {PANIC}'


def test_a_row_past_its_limit_while_building_is_read_too(monkeypatch):
    h = Harness()
    h.records.put(
        ImageBuildRecord(
            kind='desktop',
            base_os='rocky9',
            architecture='x86_64',
            status='building',
            instance_id='i-builder',
            release=VERSION,
            host='a-dead-controller',
            started_on=T0 - timedelta(hours=3),
            attempt_started_on=T0 - timedelta(hours=3),
        )
    )
    monkeypatch.setattr('ideasdk.aws.image_builds.capture_failure', lambda *a: PANIC)
    h.pipeline._enforce_time_limit(T0)
    assert h.row().error.endswith(PANIC)


def test_a_fenced_out_worker_does_not_read_the_builder_again(monkeypatch):
    """the time limit already captured this bake; a second read counted it twice"""
    h = Harness()
    capture = Mock()
    monkeypatch.setattr('ideasdk.aws.image_builds.capture_failure', capture)
    record = failing_row(h)
    newer = h.row()
    newer.status = 'failed'
    newer.host = module.TIME_LIMIT_OWNER
    h.records.put(newer)
    h.pipeline._fail(record, 'builder i-builder did not report ready within 60 minutes')
    capture.assert_not_called()
    # nor one that a retry of the row has replaced
    retry = h.row()
    retry.status, retry.host, retry.started_on = 'building', 'leader', T0 + timedelta(1)
    h.records.put(retry)
    h.pipeline._fail(record, 'builder i-builder did not report ready within 60 minutes')
    capture.assert_not_called()
    assert h.row().status == 'building'


def test_a_failed_test_launch_does_not_read_the_builder_again(monkeypatch):
    h = Harness()
    capture = Mock()
    monkeypatch.setattr('ideasdk.aws.image_builds.capture_failure', capture)
    record = failing_row(h)
    record.status = 'test_launching'
    h.pipeline._fail(record, 'ready_gate: never ready')
    capture.assert_not_called()
    assert h.row().error == 'ready_gate: never ready'


def test_a_capture_that_finds_nothing_leaves_the_reason_alone(monkeypatch):
    h = Harness()
    monkeypatch.setattr('ideasdk.aws.image_builds.capture_failure', lambda *a: None)
    h.pipeline._fail(failing_row(h), 'in-bake check failed')
    assert h.row().error == 'in-bake check failed'


def test_a_controller_host_started_seconds_ago_cleans_up_on_its_first_tick(monkeypatch):
    # the monotonic clock counts from boot: five seconds up is not a cleanup five seconds ago
    monkeypatch.setattr(module.time, 'monotonic', lambda: 5.0)
    # no stacks: nothing bakes or fails, so nothing else brings the cleanup forward
    h = Harness(stacks=[])
    h.pipeline.cleanup = Mock()
    h.pipeline.tick(now=T0)
    h.pipeline.cleanup.assert_called_once()
    # control: the next tick is inside the half hour
    h.pipeline.tick(now=T0)
    h.pipeline.cleanup.assert_called_once()


def test_a_linux_cpu_row_bakes_on_the_2xlarge_default_with_the_old_one_as_fallback():
    h = Harness(
        [
            base_stack('rocky9'),
            base_stack('rocky9', arch='arm64'),
            base_stack('windows2022'),
            base_stack('rocky9', suffix='gpu', gpu=VirtualDesktopGPU.NVIDIA),
        ]
    )
    queue_and_run(h)
    made = sorted(
        (m['ami_name'], m['instance_type'], m['fallback_instance_type'])
        for m in FakeBuilder.made
    )
    assert made == [
        ('idea-dcv-host-rocky9', 'c7i.2xlarge', 'm7i.large'),
        ('idea-dcv-host-rocky9', 'c8g.2xlarge', 'm8g.large'),
        # GPU and Windows rows were not part of the size trial: unchanged, no fallback
        ('idea-dcv-host-rocky9-nvidia', 'g4dn.xlarge', None),
        ('idea-dcv-host-windows2022', 'm7i.large', None),
    ]


def test_a_region_without_the_default_bakes_desktops_on_the_previous_one():
    h = Harness([base_stack('rocky9')])
    h.context.aws_util.return_value.is_instance_type_valid.return_value = False
    warnings = []
    h.pipeline._logger = Mock(warning=warnings.append)
    queue_and_run(h)
    assert [
        (m['instance_type'], m['fallback_instance_type']) for m in FakeBuilder.made
    ] == [('m7i.large', None)]
    assert [w for w in warnings if 'not offered' in w] == [
        'image builder c7i.2xlarge is not offered in this region; x86_64 bakes use m7i.large'
    ]


def test_a_configured_builder_type_is_used_for_cpu_rows_only():
    h = Harness(
        [
            base_stack('rocky9'),
            base_stack('rocky9', arch='arm64'),
            base_stack('rocky9', suffix='gpu', gpu=VirtualDesktopGPU.NVIDIA),
        ],
        settings={
            'builder_instance_types': {'x86_64': 'c7i.4xlarge', 'arm64': 'c8g.4xlarge'}
        },
    )
    queue_and_run(h)
    made = sorted((m['ami_name'], m['instance_type']) for m in FakeBuilder.made)
    assert made == [
        ('idea-dcv-host-rocky9', 'c7i.4xlarge'),
        ('idea-dcv-host-rocky9', 'c8g.4xlarge'),
        ('idea-dcv-host-rocky9-nvidia', 'g4dn.xlarge'),
    ]


def test_a_stored_builder_type_of_the_other_architecture_fails_the_row():
    h = Harness(
        [base_stack('rocky9', arch='arm64')],
        settings={'builder_instance_types': {'arm64': 'c7i.4xlarge'}},
    )
    queue_and_run(h)
    row = h.row(arch='arm64')
    assert row.status == 'failed'
    assert 'c7i.4xlarge is x86_64' in row.error
    assert FakeBuilder.made == []


def test_a_desktop_image_carries_its_lineage():
    h = Harness()
    queue_and_run(h)
    tags = FakeBuilder.made[0]['tags']
    assert tags['idea:ImagePipeline'] == 'desktop'
    assert (tags['idea:BakeMode'], tags['idea:BakeLineageDepth']) == ('full', '0')
    assert tags['idea:BakeRootImage'] == 'ami-stock-rocky9'
    assert len(tags['idea:BakeInputs']) == 64


# Rocky's publisher has no images in the aws-us-gov partition: nothing is ever attempted there


def gov_harness(**kwargs):
    h = Harness([base_stack('rocky9'), base_stack('rhel9')], **kwargs)
    h.ec2.meta = Mock(region_name='us-gov-west-1')
    h.pipeline._start = lambda record, blocking: True
    return h


def test_govcloud_never_queues_rocky_on_a_release_change():
    h = gov_harness(config={'vdc.software_stacks.images_baked_release': '26.10.0'})
    h.pipeline.tick(now=T0)
    assert h.row('rhel9').status == 'queued'  # the trigger ran
    assert h.row('rocky9') is None or h.row('rocky9').status == 'unsupported'


def test_govcloud_never_queues_rocky_on_a_monthly_run():
    tz = ZoneInfo('America/Chicago')
    last = datetime(2026, 9, 6, 2, 5, tzinfo=tz)
    h = gov_harness(
        config={
            LAST_RUN_KEY.replace('virtual-desktop-controller.', 'vdc.'): int(
                last.timestamp() * 1000
            )
        }
    )
    for base_os in ('rocky9', 'rhel9'):
        h.records.put(
            ImageBuildRecord(
                base_os=base_os,
                architecture='x86_64',
                status='current',
                release=VERSION,
                source_ami=f'ami-stock-{base_os}',
                current_image_id='ami-x',
                promoted_on=T0,
            )
        )
    h.pipeline.tick(now=datetime(2026, 10, 4, 2, 1, tzinfo=tz).astimezone(timezone.utc))
    assert h.row('rhel9').status == 'queued' and h.row('rhel9').trigger == 'monthly'
    assert h.row('rocky9').status == 'current'  # stored as it was, never queued
    assert {r.base_os: r for r in h.pipeline.managed()}[
        'rocky9'
    ].status == 'unsupported'


def test_govcloud_never_queues_rocky_from_a_forced_refresh():
    h = gov_harness()
    results = h.pipeline.refresh(RefreshImagesRequest(all=True, force=True), 'admin')
    outcomes = {r.row.base_os: r.outcome for r in results}
    assert outcomes['rocky9'] == 'unsupported' and outcomes['rhel9'] == 'queued'


def test_an_existing_rocky_row_in_govcloud_reads_not_available_not_failed():
    h = gov_harness()
    h.records.put(
        ImageBuildRecord(
            base_os='rocky9',
            architecture='x86_64',
            status='failed',
            error='lustre: something broke',
            current_image_id='ami-x',
        )
    )
    rows = {r.base_os: r for r in h.pipeline.managed()}
    assert rows['rocky9'].status == 'unsupported'
    assert rows['rocky9'].error.startswith('Not available in this partition: no Rocky')
    assert rows['rocky9'].current_image_id == 'ami-x'
    listed = {r.base_os: r for r in h.pipeline.list_rows()}
    assert listed['rocky9'].status == 'unsupported'


def test_a_rocky_row_queued_before_the_rule_ends_unsupported_without_a_bake():
    h = gov_harness()
    h.records.put(
        ImageBuildRecord(
            base_os='rocky9', architecture='x86_64', status='queued', host='leader'
        )
    )
    h.pipeline._start = DesktopImagePipeline._start.__get__(h.pipeline)
    h.pipeline.tick(now=T0, blocking=True)
    assert h.row().status == 'unsupported'
    assert h.row().error.startswith('Not available in this partition')


def test_a_pinned_rocky_image_in_govcloud_is_left_as_it_is():
    h = gov_harness()
    h.records.put(
        ImageBuildRecord(
            base_os='rocky9',
            architecture='x86_64',
            status='current',
            pinned=True,
            current_image_id='ami-site',
        )
    )
    rows = {r.base_os: r for r in h.pipeline.managed()}
    assert rows['rocky9'].status == 'current' and rows['rocky9'].pinned
    results = h.pipeline.refresh(RefreshImagesRequest(all=True, force=True), 'admin')
    assert {r.row.base_os: r.outcome for r in results}['rocky9'] == 'pinned'
    assert h.row().current_image_id == 'ami-site'


def test_the_commercial_partition_still_bakes_rocky():
    h = Harness([base_stack('rocky9')])
    h.pipeline._start = lambda record, blocking: True
    results = h.pipeline.refresh(RefreshImagesRequest(all=True), 'admin')
    assert results[0].outcome == 'queued'


def test_no_rocky_base_stack_is_seeded_in_a_govcloud_region():
    import yaml
    from pathlib import Path

    config = yaml.safe_load(
        (
            Path(__file__).parents[1] / 'resources' / 'base-software-stack-config.yaml'
        ).read_text()
    )
    for base_os, arches in config.items():
        if not base_os.startswith('rocky'):
            continue
        for arch in (arches or {}).values():
            assert not [r for r in arch or {} if str(r).startswith('us-gov-')], base_os
