import threading

from ideadatamodel import exceptions
from ideasdk.filesystem.filebrowser_api import FileBrowserAPI
from ideaclustermanager.app.filesystem.storage_usage import StorageUsageService
from ideaclustermanager.app.metrics.storage_metrics_service import (
    QUOTA_MAX_AGE_SECONDS,
)

QUOTA_REFRESHED_SECONDS = 60
# a quota read pages through the whole filer: a quick one answers this request, a slow one
# finishes behind it for the next, and this person sees quotas as unavailable until then
QUOTA_WAIT_SECONDS = 5


class ClusterFileBrowserAPI(FileBrowserAPI):
    def __init__(self, context):
        super().__init__(context)
        if getattr(context, 'storage_usage', None) is None:
            context.storage_usage = StorageUsageService(context)
        self.storage_usage = context.storage_usage

    @property
    def file_operations(self):
        return getattr(self.context, 'file_operations', None)

    def _require_file_operations(self):
        service = self.file_operations
        if service is None:
            raise exceptions.general_exception(
                'File operations service is not initialized.'
            )
        return service

    def has_ontap_storage(self, collector) -> bool:
        if collector is not None:
            return collector.has_ontap_storage()
        try:
            shared_storage = (
                self.context.config().get_config('shared-storage', default={}) or {}
            )
            return any(
                entry.get('provider') == 'fsx_netapp_ontap'
                for entry in shared_storage.values()
                if isinstance(entry, dict) or hasattr(entry, 'get')
            )
        except (AttributeError, TypeError):
            return False

    def invoke(self, context):
        if context.namespace == 'FileBrowser.TrashFiles':
            if not context.is_authorized_user():
                raise exceptions.unauthorized_access()
            payload = context.request_payload or {}
            context.success(
                self._require_file_operations().trash_files(
                    context.get_username(),
                    payload.get('paths'),
                )
            )
            return
        if context.namespace == 'FileBrowser.ListTrash':
            if not context.is_authorized_user():
                raise exceptions.unauthorized_access()
            context.success(
                self._require_file_operations().list_trash(context.get_username())
            )
            return
        if context.namespace == 'FileBrowser.RestoreTrash':
            if not context.is_authorized_user():
                raise exceptions.unauthorized_access()
            payload = context.request_payload or {}
            context.success(
                self._require_file_operations().restore_trash(
                    context.get_username(),
                    payload.get('ids'),
                )
            )
            return
        if context.namespace == 'FileBrowser.StartOperation':
            if not context.is_authorized_user():
                raise exceptions.unauthorized_access()
            payload = context.request_payload or {}
            context.success(
                self._require_file_operations().start_operation(
                    username=context.get_username(),
                    kind=payload.get('kind'),
                    request_id=payload.get('request_id'),
                    sources=payload.get('sources'),
                    ids=payload.get('ids'),
                    destination=payload.get('destination'),
                    on_conflict=payload.get('on_conflict'),
                )
            )
            return
        if context.namespace == 'FileBrowser.ListOperations':
            if not context.is_authorized_user():
                raise exceptions.unauthorized_access()
            context.success(
                self._require_file_operations().list_operations(context.get_username())
            )
            return
        if context.namespace == 'FileBrowser.CancelOperation':
            if not context.is_authorized_user():
                raise exceptions.unauthorized_access()
            payload = context.request_payload or {}
            context.success(
                self._require_file_operations().cancel_operation(
                    context.get_username(),
                    payload.get('operation_id'),
                )
            )
            return
        if context.namespace == 'FileBrowser.DismissOperation':
            if not context.is_authorized_user():
                raise exceptions.unauthorized_access()
            payload = context.request_payload or {}
            context.success(
                self._require_file_operations().dismiss_operation(
                    context.get_username(),
                    payload.get('operation_id'),
                )
            )
            return
        if context.namespace == 'FileBrowser.DeleteFolder':
            if not context.is_authorized_user():
                raise exceptions.unauthorized_access()
            context.success(
                self.storage_usage.delete_folder(
                    context.get_username(),
                    context.request_payload.get('path'),
                    context.request_payload.get('identity'),
                )
            )
            return
        if context.namespace != 'FileBrowser.GetStorageUsage':
            return super().invoke(context)
        if not context.is_authorized_user():
            raise exceptions.unauthorized_access()
        username = context.get_username()
        refresh = context.request_payload.get('refresh') is True
        result = self.storage_usage.get_usage(
            username, context.request_payload.get('folder'), refresh
        )
        collector = getattr(self.context, 'storage_metrics', None)
        quotas = []
        if collector is not None:
            refreshing = threading.Thread(
                target=collector.refresh_quota_reports,
                args=(QUOTA_REFRESHED_SECONDS if refresh else QUOTA_MAX_AGE_SECONDS,),
                name='quota-refresh',
                daemon=True,
            )
            refreshing.start()
            refreshing.join(QUOTA_WAIT_SECONDS)
            quotas = collector.get_user_quotas(username)
            if quotas:
                result['quotas'] = quotas
        volume = result.pop('volume', None)
        endpoint = result.pop('volume_endpoint', None)
        # A qtree's rows repeat bytes the volume's own row already counts, and another file
        # system can have a volume of this name. Which filer is not the person's to see.
        used = [
            quota['used_bytes']
            for quota in quotas
            if quota.get('volume') == volume
            and not quota.get('qtree')
            and quota.get('endpoint') == endpoint
        ]
        asked = next(
            (q for q in quotas if volume and q.get('volume') == volume),
            quotas[0] if quotas else {},
        )
        asked_volume, asked_endpoint = asked.get('volume'), asked.get('endpoint')
        for quota in quotas:
            quota.pop('endpoint', None)
        # The home's size counts everyone's files in it and the quota only this person's, and the
        # two are different measurements: on dev a home of 100,000 small files came to 9% more
        # in the folder's size than in the quota. Both only lower this, so it is a floor, and
        # the pane says so. A partial home total would make it a guess in the other direction.
        if volume and used and not result.get('partial'):
            result['outside_home_bytes'] = max(0, sum(used) - result['total']['bytes'])
        if quotas:
            unattributed = collector.unattributed_quota(asked_volume, asked_endpoint)
            if isinstance(unattributed, dict) and unattributed.get('bytes'):
                result['unattributed_quota_bytes'] = unattributed['bytes']
        if self.has_ontap_storage(collector):
            result['quota_status'] = 'available' if quotas else 'unavailable'
        context.success(result)
