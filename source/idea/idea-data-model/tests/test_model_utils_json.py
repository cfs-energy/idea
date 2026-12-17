import dataclasses
import datetime
import enum
import random
import uuid
from decimal import Decimal

from ideadatamodel.model_utils import ModelUtils


class Color(enum.Enum):
    RED = 'red'


@dataclasses.dataclass
class Point:
    x: int
    when: datetime.date


PAYLOAD = {
    'text': '\xe9 ✓ "quoted" \\ \n\t',
    'numbers': [
        0,
        -3,
        0.1,
        1.0,
        -0.0,
        123456789.125,
        1e-05,
        -1.5e-07,
        1.5e16,
        float('nan'),
        float('inf'),
    ],
    'decimals': [Decimal('1.50'), Decimal('7')],
    'when': datetime.datetime(2026, 12, 15, 1, 2, 3, 456, tzinfo=datetime.timezone.utc),
    'day': datetime.date(2026, 1, 2),
    'id': uuid.UUID(int=5),
    'color': Color.RED,
    'point': Point(1, datetime.date(2026, 1, 1)),
    'empty': [{}, []],
    'flags': [True, False, None],
}

# recorded from orjson 3.11 with the same default serializer, compact and OPT_INDENT_2
ORJSON_COMPACT = '{"text":"\xe9 ✓ \\"quoted\\" \\\\ \\n\\t","numbers":[0,-3,0.1,1.0,-0.0,123456789.125,0.00001,-1.5e-7,1.5e+16,null,null],"decimals":[1.5,7],"when":"2026-12-15T01:02:03.000456+00:00","day":"2026-01-02","id":"00000000-0000-0000-0000-000000000005","color":"red","point":{"x":1,"when":"2026-01-01"},"empty":[{},[]],"flags":[true,false,null]}'
ORJSON_INDENTED = '{\n  "text": "\xe9 ✓ \\"quoted\\" \\\\ \\n\\t",\n  "numbers": [\n    0,\n    -3,\n    0.1,\n    1.0,\n    -0.0,\n    123456789.125,\n    0.00001,\n    -1.5e-7,\n    1.5e+16,\n    null,\n    null\n  ],\n  "decimals": [\n    1.5,\n    7\n  ],\n  "when": "2026-12-15T01:02:03.000456+00:00",\n  "day": "2026-01-02",\n  "id": "00000000-0000-0000-0000-000000000005",\n  "color": "red",\n  "point": {\n    "x": 1,\n    "when": "2026-01-01"\n  },\n  "empty": [\n    {},\n    []\n  ],\n  "flags": [\n    true,\n    false,\n    null\n  ]\n}'


def test_to_json_writes_what_orjson_wrote():
    assert ModelUtils.to_json(PAYLOAD) == ORJSON_COMPACT
    assert ModelUtils.to_json(PAYLOAD, indent=True) == ORJSON_INDENTED


def test_floats_keep_the_orjson_form():
    # orjson writes exponents without a leading zero and 1e-05 as a plain decimal
    assert ModelUtils.to_json(
        [1e-07, 2.5e-10, 1e-05, -1.5e-05, 1e-04, 1e16, 1e300]
    ) == ('[1e-7,2.5e-10,0.00001,-0.000015,0.0001,1e+16,1e+300]')


def test_every_float_survives_a_round_trip():
    rng = random.Random(1)
    values = [rng.uniform(-1, 1) * 10 ** rng.randint(-12, 25) for _ in range(2000)]
    assert ModelUtils.from_json(ModelUtils.to_json(values)) == values


def test_from_json_reads_text_and_bytes():
    assert ModelUtils.from_json('{"a":[1,2.5,null]}') == {'a': [1, 2.5, None]}
    assert ModelUtils.from_json(b'{"a":true}') == {'a': True}
