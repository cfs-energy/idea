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
import opensearchpy

from ideasdk.aws.opensearch.opensearch_filters import (
    TermFilter,
    RangeFilter,
    FreeTextFilter,
    SortFilter,
)
from ideasdk.protocols import SocaContextProtocol

from typing import Optional, Dict, List
from opensearchpy import OpenSearch, Urllib3AWSV4SignerAuth, helpers

from ideadatamodel import exceptions
from ideasdk.utils import Utils


class AwsOpenSearchClient:
    def __init__(self, context: SocaContextProtocol):
        self.context = context
        self._logger = context.logger('opensearch-client')

        domain_endpoint = self.context.config().get_string(
            'analytics.opensearch.domain_endpoint', required=True
        )
        if not domain_endpoint.startswith('https://'):
            domain_endpoint = f'https://{domain_endpoint}'

        self.os_client = OpenSearch(
            hosts=[domain_endpoint],
            port=443,
            http_auth=self._build_aws_auth(),
            use_ssl=True,
            verify_certs=True,
            pool_maxsize=10,
        )

    def _build_aws_auth(self) -> Urllib3AWSV4SignerAuth:
        """Build a SigV4 signer backed by the live boto3 credential provider.

        Passing the unfrozen credentials object lets Urllib3AWSV4SignerAuth fetch
        fresh frozen credentials on every request so rotated task-role tokens take
        effect without restarting the client.
        """
        aws = self.context.aws()
        region = aws.aws_region() if aws is not None else None
        if not isinstance(region, str) or Utils.is_empty(region):
            region = self.context.config().get_string(
                'cluster.aws.region', required=True
            )

        session = getattr(aws, '_session', None) if aws is not None else None
        get_credentials = getattr(session, 'get_credentials', None)
        if callable(get_credentials):
            credentials = get_credentials()
        else:
            profile = aws.aws_profile() if aws is not None else None
            if not isinstance(profile, str) or Utils.is_empty(profile):
                profile = None
            credentials = Utils.create_boto_session(
                aws_region=region, aws_profile=profile
            ).get_credentials()

        if credentials is None:
            raise exceptions.general_exception(
                'Unable to resolve AWS credentials for OpenSearch request signing'
            )

        return Urllib3AWSV4SignerAuth(credentials, region, 'es')

    def add_index_entry(self, index_name: str, doc_id: str, body: str, **kwargs):
        timeout = kwargs.get('timeout', '10s')
        response = self.os_client.index(
            index=index_name, id=doc_id, body=body, timeout=timeout
        )
        return response['result'] == 'created'

    def bulk_index(self, index_name: str, docs: Dict[str, Dict], **kwargs):
        try:
            self._logger.info(
                f'Starting bulk index operation for index: {index_name} with {len(docs)} documents'
            )
            items = []

            for doc_id, doc in docs.items():
                items.append({'_index': index_name, '_id': doc_id, '_source': doc})

            if len(items) == 0:
                self._logger.warning(f'No items to index for index: {index_name}')
                return True

            # Log first document ID for tracing
            if len(items) > 0:
                self._logger.debug(f'First document ID to index: {items[0]["_id"]}')

            # Use bulk helper with error handling
            success, failed = helpers.bulk(
                client=self.os_client,
                actions=items,
                stats_only=False,
                raise_on_error=False,  # Don't raise exception, return errors instead
            )

            if failed:
                self._logger.error(
                    f'Bulk indexing completed with errors: {success} success, {len(failed)} failed'
                )
                for error in failed[:5]:  # Log up to 5 errors
                    self._logger.error(f'Indexing error: {error}')
                return False
            else:
                self._logger.info(
                    f'Bulk indexing completed successfully: {success} documents indexed'
                )
                return True
        except Exception as e:
            self._logger.exception(
                f'Failed to perform bulk indexing operation: {str(e)}'
            )
            return False

    def search(
        self,
        index: str,
        term_filters: Optional[List[TermFilter]] = None,
        range_filter: Optional[RangeFilter] = None,
        free_text_filter: Optional[FreeTextFilter] = None,
        sort_filter: Optional[SortFilter] = None,
        size: Optional[int] = None,
        start_from: Optional[int] = None,
        source: bool = True,
    ) -> dict:
        query = {'bool': {}}
        if Utils.is_not_empty(term_filters):
            query['bool']['must'] = Utils.get_value_as_list(
                'must', query['bool'], default=[]
            )
            for term_filter in term_filters:
                query['bool']['must'].append(term_filter.get_term_filter())

        if Utils.is_not_empty(free_text_filter):
            query['bool']['must'] = Utils.get_value_as_list(
                'must', query['bool'], default=[]
            )
            query['bool']['must'].append(free_text_filter.get_free_text_filter())

        if Utils.is_not_empty(range_filter):
            query['bool']['filter'] = Utils.get_value_as_list(
                'filter', query['bool'], default=[]
            )
            query['bool']['filter'].append(range_filter.get_range_filter())
            self._logger.debug(f'Added range filter: {range_filter.get_range_filter()}')

        sort_by = None
        if Utils.is_not_empty(sort_filter):
            sort_by = sort_filter.get_sort_filter()

        self._logger.debug(f'OpenSearch query: {Utils.to_json(query)}')

        return self._search(
            index=index,
            body={'query': query},
            sort_by=sort_by,
            size=size,
            start_from=start_from,
            source=source,
        )

    def _search(
        self,
        index: str,
        body: dict,
        sort_by: Optional[str] = None,
        size: Optional[int] = None,
        start_from: Optional[int] = None,
        source: bool = True,
    ) -> dict:
        try:
            result = self.os_client.search(
                index=index,
                body=body,
                sort=sort_by,
                size=size,
                from_=start_from,
                _source=source,
            )
        except opensearchpy.exceptions.NotFoundError:
            # if index does not exist, return False
            # this allows new index to be created automatically
            return {}
        return result

    def exists(self, index: str, body: dict):
        result = self._search(index, body, source=False)
        return (
            Utils.get_value_as_int(
                'value',
                Utils.get_value_as_dict(
                    'total', Utils.get_value_as_dict('hits', result, {}), {}
                ),
                0,
            )
            > 0
        )

    def get_template(self, name: str) -> Optional[Dict]:
        try:
            return self.os_client.indices.get_template(name=name)
        except opensearchpy.exceptions.NotFoundError:
            return None

    def delete_alias_and_index(self, name: str):
        try:
            response = self.os_client.indices.get_alias(name=name)
        except opensearchpy.exceptions.NotFoundError as _:
            response = None

        if Utils.is_empty(response):
            return

        for index_name in response:
            try:
                self.os_client.indices.delete_alias(index=index_name, name=name)
            except opensearchpy.exceptions.NotFoundError as _:
                pass
            self._logger.warning(f'Alias: {name} deleted ...')
            self.delete_index(index_name)

    def delete_index(self, name: str):
        try:
            self.os_client.indices.delete(index=name)
        except opensearchpy.exceptions.NotFoundError as _:
            pass
        self._logger.warning(f'Index: {name} deleted ...')

    def delete_template(self, name: str):
        try:
            self.os_client.indices.delete_template(name=name)
        except opensearchpy.exceptions.NotFoundError as _:
            pass
        self._logger.warning(f'Template: {name} deleted ...')

    def put_template(self, name: str, body: Dict) -> Dict:
        return self.os_client.indices.put_template(name=name, body=body)
