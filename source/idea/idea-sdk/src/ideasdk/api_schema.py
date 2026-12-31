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

import argparse
import os
from pathlib import Path

import ideadatamodel
from ideasdk.open_api import OpenAPITool
from ideasdk.utils import Utils

# module: (spec entry lists from ideadatamodel, whether the file transfer paths are included)
MODULES = {
    'cluster-manager': (
        [
            'OPEN_API_SPEC_ENTRIES_AUTH',
            'OPEN_API_SPEC_ENTRIES_EMAIL_TEMPLATES',
            'OPEN_API_SPEC_ENTRIES_PROJECTS',
            'OPEN_API_SPEC_ENTRIES_CLUSTER_SETTINGS',
            'OPEN_API_SPEC_ENTRIES_FILE_BROWSER',
            'OPEN_API_SPEC_ENTRIES_REPORTING_INSIGHTS',
        ],
        True,
    ),
    'virtual-desktop-controller': (['OPEN_API_SPEC_ENTRIES_VIRTUAL_DESKTOP'], False),
    'scheduler': (['OPEN_API_SPEC_ENTRIES_SCHEDULER'], False),
}


def build(module: str, output_file: str = None) -> None:
    root = Path(os.environ['IDEA_PROJECT_ROOT'])
    entry_lists, enable_file_transfer_entries = MODULES[module]
    api_doc_file = (
        root
        / 'source'
        / 'idea'
        / f'idea-{module}'
        / 'resources'
        / 'api'
        / 'api_doc.yml'
    )
    tool = OpenAPITool(
        api_doc=Utils.from_yaml(api_doc_file.read_text()),
        entries=[
            entry for name in entry_lists for entry in getattr(ideadatamodel, name)
        ],
        module_version=(root / 'IDEA_VERSION.txt').read_text().strip(),
        enable_file_transfer_entries=enable_file_transfer_entries,
    )
    output_format = (
        'json' if output_file is not None and output_file.endswith('.json') else 'yaml'
    )
    spec_content = tool.generate(output_format=output_format)
    if output_file is None:
        print(spec_content)
        return
    Path(output_file).parent.mkdir(parents=True, exist_ok=True)
    Path(output_file).write_text(spec_content)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('module', choices=list(MODULES))
    parser.add_argument('--output-file')
    args = parser.parse_args()
    build(args.module, args.output_file)
