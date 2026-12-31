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

from ideadatamodel import constants, exceptions, errorcodes
from typing import Optional, Union, Any, List, Tuple, Set, Dict, TypeVar, Mapping
import dataclasses
import datetime
import enum
import json
import json.encoder
import hashlib
import re
from decimal import Decimal
from pydantic import BaseModel

T = TypeVar('T')
TRUE_VALUES = ('true', 'yes', 'y', '1')
FALSE_VALUES = ('false', 'no', 'n', '0')


def json_serializer(obj):
    # the types orjson wrote natively, written the same way
    if isinstance(obj, (datetime.datetime, datetime.date, datetime.time)):
        return obj.isoformat()
    if isinstance(obj, enum.Enum):
        return obj.value
    if dataclasses.is_dataclass(obj) and not isinstance(obj, type):
        return {
            field.name: getattr(obj, field.name) for field in dataclasses.fields(obj)
        }
    if isinstance(obj, Decimal):
        s = str(obj)
        if '.' in s:
            return float(s)
        else:
            return int(s)
    else:
        return str(obj)


# json writes NaN, Infinity, 1e-05 and 1e-07 where orjson wrote null, null, 0.00001 and 1e-7
_FLOAT_DIFFERENCE = re.compile(r'NaN|Infinity|e-0\d')


def _orjson_float(value: float) -> str:
    if value != value or value in (float('inf'), float('-inf')):
        return 'null'
    text = float.__repr__(value)
    fifth = re.fullmatch(r'(-?)(\d)(?:\.(\d+))?e-05', text)
    if fifth:
        sign, lead, fraction = fifth.groups()
        return f'{sign}0.0000{lead}{fraction or ""}'
    return re.sub(r'e-0(?=\d)', 'e-', text)


def dumps(payload: Any, indent: bool = False) -> str:
    """json text of a payload, written as orjson wrote it: UTF-8 kept, compact unless indented"""
    key_separator = ': ' if indent else ':'
    text = json.dumps(
        payload,
        default=json_serializer,
        ensure_ascii=False,
        indent=2 if indent else None,
        separators=(',', key_separator),
    )
    if not _FLOAT_DIFFERENCE.search(text):
        return text
    # the pure Python encoder is the one that takes a float formatter
    iterencode = json.encoder._make_iterencode(
        {},
        json_serializer,
        json.encoder.encode_basestring,
        '  ' if indent else None,
        _orjson_float,
        key_separator,
        ',',
        False,
        False,
        True,
    )
    return ''.join(iterencode(payload, 0))


_ARRAY_JOB_SUFFIX = '-array'
_SUBJOB_ID = re.compile(r'([0-9]+)\[[0-9]+\]', re.ASCII)


class ModelUtils:
    @staticmethod
    def is_empty(value: Optional[Any]) -> bool:
        if value is None:
            return True
        if isinstance(value, str):
            return len(value.strip()) == 0
        if isinstance(value, List):
            return len(value) == 0
        if isinstance(value, Tuple):
            return len(value) == 0
        if isinstance(value, Set):
            return len(value) == 0
        if isinstance(value, Dict):
            return len(value) == 0
        if isinstance(value, dict):
            return len(value) == 0
        if isinstance(value, bytearray):
            return len(value) == 0
        if isinstance(value, bytes):
            return len(value) == 0
        return False

    @staticmethod
    def is_not_empty(value: Optional[Any]) -> bool:
        return not ModelUtils.is_empty(value)

    @staticmethod
    def is_true(value: Optional[Union[str, bool, int]], default=False) -> bool:
        if value is None:
            return default
        if isinstance(value, bool):
            return value is True
        if isinstance(value, int):
            return bool(value) is True
        if ModelUtils.is_empty(value):
            return default
        return value.strip().lower() in TRUE_VALUES

    @staticmethod
    def is_false(value: Optional[Union[str, bool, int]], default=False) -> bool:
        if value is None:
            return default
        if isinstance(value, bool):
            return value is False
        if isinstance(value, int):
            return bool(value) is False
        if ModelUtils.is_empty(value):
            return default
        return value.strip().lower() in FALSE_VALUES

    @staticmethod
    def is_int(value: Union[str, int]):
        if isinstance(value, int):
            return True
        if isinstance(value, Decimal):
            return True
        if isinstance(value, str) or isinstance(value, float):
            try:
                int(value)
                return True
            except ValueError:
                return False
        return False

    @staticmethod
    def is_float(value: Optional[Union[str, float]]):
        if value is None:
            return False
        if isinstance(value, float):
            return True
        if isinstance(value, Decimal):
            return True
        if isinstance(value, str) or isinstance(value, int):
            try:
                float(value)
                return True
            except ValueError:
                return False
        return False

    @staticmethod
    def get_as_string(value: Optional[Any], default: str = None) -> Optional[str]:
        if value is None:
            return default
        if isinstance(value, str):
            stripped = value.strip()
            if len(stripped) == 0:
                return default
            else:
                return stripped
        if isinstance(value, bytes) or isinstance(value, bytearray):
            return ModelUtils.from_bytes(value)

        return str(value)

    @staticmethod
    def get_as_int(
        value: Optional[Union[float, int, str]], default: int = None
    ) -> Optional[int]:
        if value is None:
            return default
        if isinstance(value, int):
            return value
        if isinstance(value, float):
            return int(value)
        if isinstance(value, Decimal):
            return int(value)
        if isinstance(value, str):
            if ModelUtils.is_int(value):
                return int(value)
            if ModelUtils.is_float(value):
                return int(float(value))
        return default

    @staticmethod
    def get_as_float(
        value: Optional[Union[float, str]], default: float = None
    ) -> Optional[float]:
        if value is None:
            return None if default is None else float(default)
        if isinstance(value, float):
            return value
        if isinstance(value, int):
            return float(value)
        if isinstance(value, Decimal):
            return float(value)
        if isinstance(value, str):
            if ModelUtils.is_float(value):
                return float(value)
            if ModelUtils.is_int(value):
                return float(value)
        return None if default is None else float(default)

    @staticmethod
    def get_as_decimal(
        value: Optional[Union[float, str]], default: Decimal = None
    ) -> Optional[Decimal]:
        if value is None:
            return None if default is None else float(default)
        # Decimal(0.1) carries the float's 55 binary digits, which DynamoDB's serializer
        # refuses as inexact; the value as written is what is stored (DM-20)
        if isinstance(value, float):
            return Decimal(str(value))
        if isinstance(value, int):
            return Decimal(value)
        if isinstance(value, Decimal):
            return value
        if isinstance(value, str):
            if ModelUtils.is_float(value):
                return Decimal(float(value))
            if ModelUtils.is_int(value):
                return Decimal(float(value))
        return None if default is None else default

    @staticmethod
    def get_as_bool(
        value: Optional[Union[bool, str, int]], default=None
    ) -> Optional[bool]:
        if ModelUtils.is_empty(value) is None:
            return default
        if isinstance(value, bool):
            return value
        if isinstance(value, int):
            return bool(value)
        if isinstance(value, str):
            if ModelUtils.is_true(value):
                return True
            elif ModelUtils.is_false(value):
                return False
        return default

    @staticmethod
    def get_as_dict(value, default: dict = None) -> Optional[dict]:
        if value is None:
            return default
        if isinstance(value, dict):
            if len(value.keys()) == 0:
                return default
            else:
                return value
        else:
            return default

    @staticmethod
    def get_first(value: Optional[List], default: Any = None) -> Optional[Any]:
        if value is None:
            return default
        if isinstance(value, List):
            if len(value) == 0:
                return default
            return value[0]
        return default

    @staticmethod
    def get_as_list(value, default: list = None) -> Optional[list]:
        if value is None:
            return default
        if isinstance(value, list):
            if len(value) == 0:
                return default
            else:
                return value
        else:
            return default

    @staticmethod
    def get_as_bool_list(value, default: List[bool] = None) -> Optional[List[bool]]:
        entries = ModelUtils.get_as_list(value, default)
        if entries is None:
            return default
        result = []
        for entry in entries:
            entry_ = ModelUtils.get_as_bool(entry)
            if entry_ is None:
                continue
            result.append(entry_)
        return result

    @staticmethod
    def get_as_string_list(value, default: List[str] = None) -> Optional[List[str]]:
        entries = ModelUtils.get_as_list(value, default)
        if entries is None:
            return default
        result = []
        for entry in entries:
            entry_ = ModelUtils.get_as_string(entry)
            if entry_ is None:
                continue
            result.append(entry_)
        return result

    @staticmethod
    def get_as_int_list(value, default: List[int] = None) -> Optional[List[int]]:
        entries = ModelUtils.get_as_list(value, default)
        if entries is None:
            return default
        result = []
        for entry in entries:
            entry_ = ModelUtils.get_as_int(entry)
            if entry_ is None:
                continue
            result.append(entry_)
        return result

    @staticmethod
    def get_as_float_list(value, default: List[float] = None) -> Optional[List[float]]:
        entries = ModelUtils.get_as_list(value, default)
        if entries is None:
            return default
        result = []
        for entry in entries:
            entry_ = ModelUtils.get_as_float(entry)
            if entry_ is None:
                continue
            result.append(entry_)
        return result

    @staticmethod
    def get_as_dict_list(value, default: List[Dict] = None) -> Optional[List[Dict]]:
        entries = ModelUtils.get_as_list(value, default)
        if entries is None:
            return default
        result = []
        for entry in entries:
            entry_ = ModelUtils.get_as_dict(entry)
            if entry_ is None:
                continue
            result.append(entry_)
        return result

    @staticmethod
    def get_as_one_of(value, one_of: Set[Any], default: Any):
        if value is None:
            return default
        if value in one_of:
            return value
        return default

    @staticmethod
    def value_exists(key: str, obj: dict = None) -> bool:
        if obj is None:
            return False
        if key not in obj:
            return False
        value = obj[key]
        if value is None:
            return False
        if isinstance(value, list) or isinstance(value, dict) or isinstance(value, str):
            return not ModelUtils.is_empty(value=value)
        return True

    @staticmethod
    def get_value_as_int(
        key: str, obj: Mapping = None, default: int = None
    ) -> Optional[int]:
        if not ModelUtils.value_exists(key=key, obj=obj):
            return default
        return ModelUtils.get_as_int(value=obj[key], default=default)

    @staticmethod
    def get_value_as_float(
        key: str, obj: Mapping = None, default: float = None
    ) -> Optional[float]:
        if not ModelUtils.value_exists(key=key, obj=obj):
            return default
        return ModelUtils.get_as_float(value=obj[key], default=default)

    @staticmethod
    def get_value_as_decimal(
        key: str, obj: Mapping = None, default: float = None
    ) -> Optional[Decimal]:
        if not ModelUtils.value_exists(key=key, obj=obj):
            return default
        return ModelUtils.get_as_decimal(value=obj[key], default=default)

    @staticmethod
    def get_value_as_bool(
        key: str, obj: Mapping = None, default: bool = None
    ) -> Optional[bool]:
        if not ModelUtils.value_exists(key=key, obj=obj):
            return default
        return ModelUtils.get_as_bool(value=obj[key], default=default)

    @staticmethod
    def get_value_as_string(
        key: str, obj: Mapping = None, default: str = None
    ) -> Optional[str]:
        if not ModelUtils.value_exists(key=key, obj=obj):
            return default

        return ModelUtils.get_as_string(value=obj[key], default=default)

    @staticmethod
    def get_value_as_dict(
        key: str, obj: Mapping = None, default: dict = None
    ) -> Optional[dict]:
        if not ModelUtils.value_exists(key=key, obj=obj):
            return default
        return ModelUtils.get_as_dict(value=obj[key], default=default)

    @staticmethod
    def get_value_as_list(
        key: str, obj: Mapping = None, default: list = None
    ) -> Optional[list]:
        if not ModelUtils.value_exists(key=key, obj=obj):
            return default
        return ModelUtils.get_as_list(value=obj[key], default=default)

    @staticmethod
    def get_any_value(
        key: str, obj: Mapping = None, default: Any = None
    ) -> Optional[Any]:
        if not ModelUtils.value_exists(key=key, obj=obj):
            return default
        return obj[key]

    @staticmethod
    def are_equal(str1: Optional[str], str2: Optional[str]) -> bool:
        if str1 is None and str2 is None:
            return True
        if str1 is None:
            return False
        if str2 is None:
            return False
        return str1 == str2

    @staticmethod
    def are_not_equal(str1: Optional[str], str2: Optional[str]) -> bool:
        return not ModelUtils.are_equal(str1, str2)

    @staticmethod
    def are_empty(*args) -> bool:
        if ModelUtils.is_empty(args):
            return True
        for arg in args:
            if not ModelUtils.is_empty(arg):
                return False
        return True

    @staticmethod
    def is_any_empty(*args) -> bool:
        if ModelUtils.is_empty(args):
            return True
        for arg in args:
            if ModelUtils.is_empty(arg):
                return True
        return False

    @staticmethod
    def check_required(label: str, value: Optional[Any]):
        """
        check if the value is empty or not.
        if value is empty, raise an exception for the label.
        :param label: label for the value
        :param value: the value to be checked
        :return: None
        """
        if ModelUtils.is_empty(value):
            raise exceptions.SocaException(
                error_code=errorcodes.INVALID_PARAMS,
                message=f'Invalid arguments. {label} is required.',
            )

    @staticmethod
    def from_bytes(value: Union[bytes, bytearray]) -> str:
        if isinstance(value, bytes):
            return str(value, constants.DEFAULT_ENCODING)
        else:
            return value.decode(constants.DEFAULT_ENCODING)

    @staticmethod
    def to_bytes(value: str) -> bytes:
        return value.encode(constants.DEFAULT_ENCODING)

    @staticmethod
    def to_json(payload: Union[BaseModel, Any], indent=False) -> str:
        if isinstance(payload, BaseModel):
            if indent:
                return payload.model_dump_json(
                    exclude_none=True, by_alias=True, indent=2
                )
            else:
                return payload.model_dump_json(exclude_none=True, by_alias=True)
        else:
            return dumps(payload, indent)

    @staticmethod
    def from_json(data: str) -> Union[Dict, List]:
        return json.loads(data)

    @staticmethod
    def shake_256(data: str, num_bytes: int = 5) -> str:
        return hashlib.shake_256(data.encode('utf-8')).hexdigest(num_bytes)

    @staticmethod
    def array_parent_id(job_id: Optional[str]) -> Optional[str]:
        """
        the array a subjob belongs to: 123[] for 123[4]. None for anything else, an array's
        own 123[] included. An array is one job under its parent id, with one job_uid, one
        stack and one record; its subjobs are runs of that job and never jobs of their own.
        """
        match = _SUBJOB_ID.fullmatch(job_id or '')
        return f'{match.group(1)}[]' if match else None

    @staticmethod
    def is_array_job_id(job_id: Optional[str]) -> bool:
        """an array's own id, 123[]"""
        return bool(job_id) and job_id.endswith('[]')

    @staticmethod
    def aws_job_id(job_id: Optional[str]) -> Optional[str]:
        """
        the PBS job id as AWS names and tags take it. An array parent's 123[] becomes 123-array:
        stack names, log groups and metric namespaces refuse brackets. The idea:JobId tag
        carries the same value so lookups by tag and by name agree. A subjob's 123[4] names
        its array's resources, since a subjob has none of its own.
        """
        job_id = ModelUtils.array_parent_id(job_id) or job_id
        if job_id is not None and job_id.endswith('[]'):
            return f'{job_id[:-2]}{_ARRAY_JOB_SUFFIX}'
        return job_id

    @staticmethod
    def pbs_job_id(aws_job_id: Optional[str]) -> Optional[str]:
        """the job id PBS knows, from a value aws_job_id made"""
        if aws_job_id is not None and aws_job_id.endswith(_ARRAY_JOB_SUFFIX):
            return f'{aws_job_id[: -len(_ARRAY_JOB_SUFFIX)]}[]'
        return aws_job_id

    @staticmethod
    def walltime_to_seconds(walltime: str) -> int:
        """
        converts wall time to seconds
        walltime format: 00:23:30
        :param walltime:
        :return: seconds as int
        """
        hour, minute, seconds = walltime.split(':')
        return int(hour) * 3600 + int(minute) * 60 + int(seconds)
