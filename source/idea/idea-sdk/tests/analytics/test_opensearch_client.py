"""Exercise the pinned HTTP client, bulk helper, and SigV4 signer without an OpenSearch server."""

from unittest.mock import Mock

from botocore.credentials import Credentials, ReadOnlyCredentials
from opensearchpy import Urllib3AWSV4SignerAuth
import pytest

from ideadatamodel import exceptions
from ideasdk.aws.opensearch.aws_opensearch_client import AwsOpenSearchClient


def _make_context(credentials=None, region='us-east-2'):
    context = Mock()
    values = {
        'analytics.opensearch.domain_endpoint': 'search.example.invalid',
        'cluster.aws.region': region,
    }
    context.config().get_string.side_effect = lambda key, **_: values[key]
    context.aws().aws_region.return_value = region
    context.aws().aws_profile.return_value = None
    context.aws()._session.get_credentials.return_value = credentials
    return context


def test_http_client_supports_the_sdk_operations():
    creds = Credentials('AKIAEXAMPLE000000001', 'secret-one', 'token-one')
    client = AwsOpenSearchClient(_make_context(credentials=creds))
    request = Mock()
    client.os_client.transport.perform_request = request

    request.return_value = {'result': 'created'}
    assert client.add_index_entry('jobs', 'job-1', '{"state":"R"}')
    assert request.call_args.args[:2] == ('PUT', '/jobs/_doc/job-1')

    request.return_value = {'items': [{'index': {'status': 201}}]}
    assert client.bulk_index('jobs', {'job-1': {'state': 'R'}})
    assert request.call_args.args[:2] == ('POST', '/_bulk')
    assert '"_id":"job-1"' in request.call_args.kwargs['body']

    request.return_value = {'hits': {'total': {'value': 1}, 'hits': []}}
    assert client.search('jobs', size=10)['hits']['total']['value'] == 1
    assert client.exists('jobs', {'query': {'match_all': {}}})
    assert request.call_args.args[:2] == ('POST', '/jobs/_search')

    request.return_value = {'jobs': {'index_patterns': ['jobs-*']}}
    assert client.get_template('jobs')['jobs']['index_patterns'] == ['jobs-*']
    assert request.call_args.args[:2] == ('GET', '/_template/jobs')
    client.put_template('jobs', {'index_patterns': ['jobs-*']})
    assert request.call_args.args[:2] == ('PUT', '/_template/jobs')
    client.delete_template('jobs')
    assert request.call_args.args[:2] == ('DELETE', '/_template/jobs')

    request.reset_mock()
    request.return_value = {'jobs-1': {}}
    client.delete_alias_and_index('jobs')
    assert [call.args[:2] for call in request.call_args_list] == [
        ('GET', '/_alias/jobs'),
        ('DELETE', '/jobs-1/_alias/jobs'),
        ('DELETE', '/jobs-1'),
    ]


def test_http_client_signs_requests_with_sigv4_and_refreshes_credentials():
    class RotatingCredentials:
        def __init__(self):
            self.current = ReadOnlyCredentials(
                'AKIAEXAMPLE000000001', 'secret-one', 'token-one'
            )

        def get_frozen_credentials(self):
            return self.current

    rotating = RotatingCredentials()
    client = AwsOpenSearchClient(
        _make_context(credentials=rotating, region='us-west-2')
    )

    connection = client.os_client.transport.get_connection()
    assert isinstance(connection.http_auth, Urllib3AWSV4SignerAuth)

    first = connection.http_auth(
        'POST',
        'https://search.example.invalid:443/jobs/_search',
        '{"query":{"match_all":{}}}',
        {},
    )
    assert first['Authorization'].startswith(
        'AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE000000001/'
    )
    assert '/us-west-2/es/aws4_request,' in first['Authorization']
    assert first['X-Amz-Security-Token'] == 'token-one'
    assert 'X-Amz-Date' in first

    rotating.current = ReadOnlyCredentials(
        'AKIAEXAMPLE000000002', 'secret-two', 'token-two'
    )
    second = connection.http_auth(
        'POST',
        'https://search.example.invalid:443/jobs/_search',
        '{"query":{"match_all":{}}}',
        {},
    )
    assert second['Authorization'].startswith(
        'AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE000000002/'
    )
    assert second['X-Amz-Security-Token'] == 'token-two'


def test_http_client_fails_when_aws_credentials_are_missing():
    with pytest.raises(exceptions.SocaException, match='AWS credentials'):
        AwsOpenSearchClient(_make_context(credentials=None))
