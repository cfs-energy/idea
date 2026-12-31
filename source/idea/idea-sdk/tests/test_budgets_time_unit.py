"""The AWS Budgets read keeps the budget's time unit and time period."""

from datetime import datetime, timezone

import pytest

from ideasdk.aws.aws_util import AWSUtil


@pytest.fixture(autouse=True)
def currency(monkeypatch):
    monkeypatch.setattr('ideadatamodel.locale.get_currency_code', lambda: 'USD')


class StubBudgets:
    def __init__(self, budget):
        self.budget = budget

    def describe_budget(self, **_kwargs):
        return {'Budget': self.budget}


class StubCache:
    def __init__(self):
        self.entries = {}

    def get(self, key, default=None):
        return self.entries.get(key, default)

    def set(self, key, value, ttl=None):
        self.entries[key] = value


class StubContext:
    def __init__(self):
        self._cache = StubCache()

    def config(self):
        return self

    def get_string(self, _key, *_args, **_kwargs):
        return '123456789012'

    def cache(self):
        return self

    def short_term(self):
        return self._cache


class StubAWSUtil(AWSUtil):
    def __init__(self, budget):
        self._context = StubContext()
        budgets = StubBudgets(budget)
        self._aws = type('Aws', (), {'budgets': lambda _self: budgets})()


def test_time_unit_and_period_are_read_from_the_budget():
    util = StubAWSUtil(
        {
            'BudgetLimit': {'Amount': '1200', 'Unit': 'USD'},
            'TimeUnit': 'QUARTERLY',
            'TimePeriod': {
                'Start': datetime(2024, 1, 1, tzinfo=timezone.utc),
                'End': datetime(2087, 6, 15, tzinfo=timezone.utc),
            },
            'CalculatedSpend': {'ActualSpend': {'Amount': '10', 'Unit': 'USD'}},
        }
    )
    budget = util.budgets_get_budget('budget-a')
    assert budget.time_unit == 'QUARTERLY'
    assert budget.time_period_start == '2024-01-01'
    assert budget.time_period_end == '2087-06-15'
    assert budget.budget_limit.amount == 1200


def test_a_budget_without_a_time_period_reads_as_before():
    budget = StubAWSUtil(
        {'BudgetLimit': {'Amount': '100', 'Unit': 'USD'}}
    ).budgets_get_budget('budget-a')
    assert budget.time_unit is None
    assert budget.time_period_start is None and budget.time_period_end is None
