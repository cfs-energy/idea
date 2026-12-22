"""
Test Cases for the EC2 instance type price read

This is reached from a page any user can open, once per distinct instance type, so
what matters is that it never calls where there is no endpoint, never waits long, and
never asks twice after a failure. No AWS calls are made.
"""

import json

from ideadatamodel import EC2InstanceUnitPrice
from ideasdk.aws import aws_util as aws_util_module
from ideasdk.aws.aws_util import (
    AWSUtil,
    EC2_PRICES_CACHE_KEY,
    PRICING_CACHE_TTL_SECS,
    PRICING_RETRY_TTL_SECS,
    PRICING_UNAVAILABLE,
)
from ideasdk.aws.aws_client_provider import REPORTING_CLIENT_CONFIG

import pytest

INSTANCE_TYPE = 'm5.large'


class StubPriceList:
    """the published price list, already loaded or with nothing for this region"""

    def __init__(self, prices=None):
        self.prices = prices if prices is not None else {}
        self.lookups = []

    def get(self, instance_type, operating_system='Linux'):
        self.lookups.append(instance_type)
        return self.prices.get((instance_type, operating_system)) or (
            self.prices.get(instance_type) if operating_system == 'Linux' else None
        )


@pytest.fixture(autouse=True)
def price_list(monkeypatch):
    """
    no test here may reach the price list host. the fallback is exercised through this
    stub; every other test gets one that knows nothing.
    """
    stub = StubPriceList()
    monkeypatch.setattr(
        aws_util_module, 'get_ec2_price_list', lambda region, logger: stub
    )
    return stub


class StubPricing:
    def __init__(self, raises=False):
        self.raises = raises
        self.requests = []

    def get_products(self, **kwargs):
        self.requests.append(kwargs)
        if self.raises:
            raise RuntimeError('AccessDeniedException')
        return {'PriceList': []}


class StubAwsClientProvider:
    def __init__(self, pricing, partition='aws', region='us-east-2'):
        self._pricing = pricing
        self._partition = partition
        self._region = region

    def aws_partition(self):
        return self._partition

    def aws_region(self):
        return self._region

    def pricing(self):
        return self._pricing


class StubCache:
    def __init__(self):
        self.entries = {}
        self.ttls = {}

    def get(self, key, default=None):
        return self.entries.get(key, default)

    def set(self, key, value, ttl=None):
        self.entries[key] = value
        self.ttls[key] = ttl


class StubCacheProvider:
    def __init__(self):
        self._long_term = StubCache()

    def long_term(self):
        return self._long_term

    def short_term(self):
        return self._long_term


class StubLogger:
    def __init__(self):
        self.messages = []

    def warning(self, message, *args, **kwargs):
        self.messages.append(str(message))


class StubContext:
    def __init__(self):
        self._cache = StubCacheProvider()

    def cache(self):
        return self._cache


class StubAWSUtil(AWSUtil):
    """AWSUtil with only what the pricing read touches"""

    def __init__(self, pricing, partition='aws'):
        self._context = StubContext()
        self._logger = StubLogger()
        self._aws = StubAwsClientProvider(pricing, partition=partition)


def test_no_call_is_made_outside_the_commercial_partition():
    pricing = StubPricing()
    aws_util = StubAWSUtil(pricing, partition='aws-us-gov')

    assert aws_util.get_ec2_instance_type_unit_price(INSTANCE_TYPE) is None
    # the pricing api has no govcloud endpoint: calling it there hangs until it times
    # out, once per instance type, on a page a user is waiting on
    assert pricing.requests == []


def test_the_price_list_answers_outside_the_commercial_partition(price_list):
    price_list.prices[INSTANCE_TYPE] = EC2InstanceUnitPrice(
        ondemand=0.121, reserved=0.08
    )
    pricing = StubPricing()
    aws_util = StubAWSUtil(pricing, partition='aws-us-gov')

    unit_price = aws_util.get_ec2_instance_type_unit_price(INSTANCE_TYPE)

    assert unit_price.ondemand == 0.121
    assert unit_price.reserved == 0.08
    # still no api call: the rates came from the published offer file
    assert pricing.requests == []
    assert price_list.lookups == [INSTANCE_TYPE]


def test_a_failed_api_call_falls_back_to_the_price_list(price_list):
    price_list.prices[INSTANCE_TYPE] = EC2InstanceUnitPrice(
        ondemand=0.096, reserved=0.06
    )
    pricing = StubPricing(raises=True)
    aws_util = StubAWSUtil(pricing)

    assert aws_util.get_ec2_instance_type_unit_price(INSTANCE_TYPE).ondemand == 0.096

    # the failure is still remembered, so the second read pays for no timeout and is
    # answered from the offer file again
    assert aws_util.get_ec2_instance_type_unit_price(INSTANCE_TYPE).ondemand == 0.096
    assert len(pricing.requests) == 1
    assert price_list.lookups == [INSTANCE_TYPE, INSTANCE_TYPE]


def test_a_failure_is_remembered_as_unavailable_and_not_asked_again():
    pricing = StubPricing(raises=True)
    aws_util = StubAWSUtil(pricing)

    assert aws_util.get_ec2_instance_type_unit_price(INSTANCE_TYPE) is None
    assert len(pricing.requests) == 1

    # second read on the same page load must not pay for the timeout again
    assert aws_util.get_ec2_instance_type_unit_price(INSTANCE_TYPE) is None
    assert len(pricing.requests) == 1

    cache = aws_util._context.cache().long_term()
    key = f'aws.pricing.instance-type.{INSTANCE_TYPE}'
    # remembered as unavailable rather than as a real price of zero, and it expires
    assert cache.entries[key] == PRICING_UNAVAILABLE
    assert cache.ttls[key] == PRICING_CACHE_TTL_SECS


def test_a_failure_is_never_cached_as_a_free_instance():
    pricing = StubPricing(raises=True)
    aws_util = StubAWSUtil(pricing)
    aws_util.get_ec2_instance_type_unit_price(INSTANCE_TYPE)

    cached = (
        aws_util._context.cache()
        .long_term()
        .entries[f'aws.pricing.instance-type.{INSTANCE_TYPE}']
    )
    assert getattr(cached, 'ondemand', None) != 0.0


def test_the_pricing_client_fails_fast():
    # reached over the internet from one commercial endpoint, and never on a critical
    # path: it must not inherit the default 60s connect and read timeouts
    assert REPORTING_CLIENT_CONFIG.connect_timeout == 5
    assert REPORTING_CLIENT_CONFIG.read_timeout == 10
    assert REPORTING_CLIENT_CONFIG.retries['max_attempts'] == 2


def test_the_pricing_client_is_built_with_that_config():
    import inspect
    from ideasdk.aws import aws_client_provider

    source = inspect.getsource(aws_client_provider.AwsClientProvider)
    # the branch that assigns the fail-fast config must cover pricing, not just cost
    # explorer
    assert 'AWS_CLIENT_COST_EXPLORER, AWS_CLIENT_PRICING' in source
    assert 'config = REPORTING_CLIENT_CONFIG' in source


def test_an_answer_with_no_on_demand_rate_is_unavailable_not_free(price_list):
    # SLP-19: an empty answer was cached as a price of 0.00
    pricing = StubPricing()  # answers PriceList: []
    aws_util = StubAWSUtil(pricing)
    assert aws_util.get_ec2_instance_type_unit_price(INSTANCE_TYPE) is None
    assert aws_util.get_ec2_instance_type_unit_price(INSTANCE_TYPE) is None
    assert len(pricing.requests) == 1


class AnsweringPricing(StubPricing):
    """answers the way the pricing api does: one product per OS, matched by description"""

    def __init__(self, rates):
        super().__init__()
        self.rates = rates

    def get_products(self, **kwargs):
        self.requests.append(kwargs)
        products = []
        for operating_system, rate in self.rates.items():
            products.append(
                repr(
                    {
                        'terms': {
                            'OnDemand': {
                                'S': {
                                    'priceDimensions': {
                                        'R': {
                                            'description': f'$x per On Demand {operating_system} {INSTANCE_TYPE} Instance Hour',
                                            'pricePerUnit': {'USD': str(rate)},
                                        }
                                    }
                                }
                            }
                        }
                    }
                )
            )
        return {'PriceList': products}


def test_the_windows_rate_is_read_and_cached_apart_from_linux():
    aws_util = StubAWSUtil(AnsweringPricing({'Linux': 0.096, 'Windows': 0.188}))

    linux = aws_util.get_ec2_instance_type_unit_price(INSTANCE_TYPE)
    windows = aws_util.get_ec2_instance_type_unit_price(INSTANCE_TYPE, 'Windows')

    assert linux.ondemand == 0.096
    assert windows.ondemand == 0.188
    assert windows.ondemand > linux.ondemand
    cache = aws_util._context.cache().long_term().entries
    assert cache[f'aws.pricing.instance-type.{INSTANCE_TYPE}'].ondemand == 0.096
    assert cache[f'aws.pricing.instance-type.windows.{INSTANCE_TYPE}'].ondemand == 0.188


def test_a_missing_windows_rate_is_unavailable_never_the_linux_one(price_list):
    price_list.prices[INSTANCE_TYPE] = EC2InstanceUnitPrice(
        ondemand=0.096, reserved=0.06
    )
    aws_util = StubAWSUtil(AnsweringPricing({'Linux': 0.096}))

    assert aws_util.get_ec2_instance_type_unit_price(INSTANCE_TYPE, 'Windows') is None
    # and outside the commercial partition the price list has no windows row either
    gov = StubAWSUtil(StubPricing(), partition='aws-us-gov')
    assert gov.get_ec2_instance_type_unit_price(INSTANCE_TYPE, 'Windows') is None


def test_an_unknown_operating_system_is_not_priced():
    pricing = StubPricing()
    aws_util = StubAWSUtil(pricing)
    assert aws_util.get_ec2_instance_type_unit_price(INSTANCE_TYPE, 'RHEL') is None
    assert pricing.requests == []


def listed(instance_type, rate, operating_system='Linux', reserved=None):
    """one product as the pricing api lists it: a JSON string"""
    terms = {
        'OnDemand': {
            'S': {
                'priceDimensions': {
                    'R': {
                        'description': f'$x per On Demand {operating_system} {instance_type} Instance Hour',
                        'pricePerUnit': {'USD': str(rate)},
                    }
                }
            }
        }
    }
    if reserved is not None:
        terms['Reserved'] = {
            option: {
                'termAttributes': {
                    'OfferingClass': 'standard',
                    'LeaseContractLength': '1yr',
                    'PurchaseOption': option,
                },
                'priceDimensions': {
                    'R': {
                        'description': f'Linux/UNIX (Amazon VPC), {instance_type}',
                        'pricePerUnit': {'USD': str(amount)},
                    }
                },
            }
            for option, amount in {'No Upfront': reserved, 'All Upfront': 0}.items()
        }
    return json.dumps(
        {'product': {'attributes': {'instanceType': instance_type}}, 'terms': terms}
    )


class PagedPricing:
    """answers page by page; an exception in the list is raised in its place"""

    def __init__(self, pages):
        self.pages = pages
        self.requests = []

    def get_products(self, **kwargs):
        self.requests.append(dict(kwargs))
        index = int(kwargs.get('NextToken', 0))
        page = self.pages[index]
        if isinstance(page, Exception):
            raise page
        answer = {'PriceList': page}
        if index + 1 < len(self.pages):
            answer['NextToken'] = str(index + 1)
        return answer


def test_one_listing_prices_every_size_without_a_call_per_size(price_list):
    pricing = PagedPricing(
        [
            [listed('m5.large', 0.096, reserved=0.06), listed('m8a.medium', 0.06)],
            [listed('m8a.xlarge', 0.24), listed('free.size', 0)],
        ]
    )
    aws_util = StubAWSUtil(pricing)

    assert aws_util.read_ec2_unit_prices() is True
    assert len(pricing.requests) == 2
    large = aws_util.get_ec2_instance_type_unit_price('m5.large')
    assert (large.ondemand, large.reserved) == (0.096, 0.06)
    assert aws_util.get_ec2_instance_type_unit_price('m8a.xlarge').ondemand == 0.24
    # neither a zero nor a size the listing lacks reads as a price, or costs a call
    assert aws_util.get_ec2_instance_type_unit_price('free.size') is None
    assert aws_util.get_ec2_instance_type_unit_price('x9z.huge') is None
    # a second reader uses the first one's answer
    assert aws_util.read_ec2_unit_prices() is True
    assert len(pricing.requests) == 2


def test_a_listing_that_breaks_off_is_dropped_whole_and_asked_again_soon():
    pricing = PagedPricing(
        [[listed('m5.large', 0.096)], RuntimeError('ThrottlingException')]
    )
    aws_util = StubAWSUtil(pricing)

    assert aws_util.read_ec2_unit_prices() is False
    assert aws_util.read_ec2_unit_prices() is False
    assert len(pricing.requests) == 2
    cache = aws_util._context.cache().long_term()
    assert cache.entries.get(EC2_PRICES_CACHE_KEY.format('linux')) is None
    failed = EC2_PRICES_CACHE_KEY.format('linux') + '.failed'
    assert cache.ttls[failed] == PRICING_RETRY_TTL_SECS


def test_the_linux_listing_never_answers_for_windows():
    aws_util = StubAWSUtil(PagedPricing([[listed('m5.large', 0.096)]]))
    aws_util.read_ec2_unit_prices()
    aws_util._aws = StubAwsClientProvider(StubPricing())
    assert aws_util.get_ec2_instance_type_unit_price('m5.large', 'Windows') is None


def test_no_listing_is_read_outside_the_commercial_partition():
    pricing = PagedPricing([[listed('m5.large', 0.096)]])
    assert StubAWSUtil(pricing, partition='aws-us-gov').read_ec2_unit_prices() is False
    assert pricing.requests == []


def test_a_throttled_size_is_asked_for_again_within_minutes():
    aws_util = StubAWSUtil(PagedPricing([RuntimeError('ThrottlingException')]))
    assert aws_util.get_ec2_instance_type_unit_price(INSTANCE_TYPE) is None
    ttls = aws_util._context.cache().long_term().ttls
    assert ttls[f'aws.pricing.instance-type.{INSTANCE_TYPE}'] == PRICING_RETRY_TTL_SECS
