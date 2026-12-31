"""Text checks hk has no builtin for. Usage: hook-checks.py json|toml|text|tabs [--fix] FILE..."""

import json
from pathlib import Path
import sys
import tomllib

# what texthooks fix-ligatures and fix-spaces replaced
REPLACEMENTS = {
    '\ufb00': 'ff',
    '\ufb01': 'fi',
    '\ufb02': 'fl',
    '\ufb03': 'ffi',
    '\ufb04': 'ffl',
    **{c: ' ' for c in '\u00a0\u202f\u205f\u3000'},
    **{chr(c): ' ' for c in range(0x2000, 0x200B)},
}


def unique_keys(pairs):
    keys = [key for key, _ in pairs]
    for key in keys:
        if keys.count(key) > 1:
            raise ValueError(f'duplicate key: {key}')
    return dict(pairs)


def fixed(kind, name, text):
    """the file's text as the check wants it; raises ValueError when it cannot be read"""
    if kind == 'json':
        value = json.loads(text, object_pairs_hook=unique_keys)
        if name.endswith('package.json'):
            return text
        return json.dumps(value, indent=2) + '\n'
    if kind == 'toml':
        tomllib.loads(text)
        return text
    if kind == 'tabs':
        return text.expandtabs(4)
    text = text.replace('\r\n', '\n')
    return text.translate(str.maketrans(REPLACEMENTS))


def main(kind, *names):
    fix = names[:1] == ('--fix',)
    failed = False
    for name in names[fix:]:
        path = Path(name)
        try:
            # newline='' keeps CRLF for the text check to see
            text = path.read_text(encoding='utf-8', errors='strict', newline='')
            wanted = fixed(kind, name, text)
        except (ValueError, UnicodeError) as error:
            print(f'{name}: {error}')
            failed = True
            continue
        if wanted != text:
            print(f'{name}: {kind}')
            failed = True
            if fix:
                path.write_text(wanted, encoding='utf-8', newline='')
    return int(failed)


if __name__ == '__main__':
    raise SystemExit(main(*sys.argv[1:]))
