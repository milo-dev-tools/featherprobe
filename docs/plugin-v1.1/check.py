"""Offline reference checks for NodePulse plugin authors. Never executes a plugin."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import sys

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from jsonschema import Draft202012Validator
from referencing import Registry, Resource


HERE = Path(__file__).resolve().parent
V1 = HERE.parent / 'plugin-v1'
BUDGETS = {'network.bulk': 'network_bytes', 'disk.temporary': 'temporary_bytes',
           'cpu.benchmark': 'cpu_threads'}
NUMERIC = ('integer', 'number')


def validators():
    registry = Registry()
    schemas = {}
    for path in (V1 / 'manifest.schema.json', V1 / 'report.schema.json',
                 HERE / 'plugin.schema.json', HERE / 'draft.schema.json'):
        schema = json.loads(path.read_text(encoding='utf-8'))
        schema['$id'] = path.as_uri()
        Draft202012Validator.check_schema(schema)
        registry = registry.with_resource(path.as_uri(), Resource.from_contents(schema))
        schemas[path.name.split('.')[0]] = schema
    return {name: Draft202012Validator(schema, registry=registry)
            for name, schema in schemas.items()}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def read(path, limit):
    with path.open('rb') as stream:
        raw = stream.read(limit + 1)
    require(len(raw) <= limit, f'{path.name} 超过 {limit} 字节')
    return raw


def parse(raw):
    def pairs(items):
        obj = dict(items)
        require(len(obj) == len(items), 'JSON 键重复')
        return obj

    def check(value, path=()):
        if isinstance(value, str):
            require(not re.search(r'[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\ud800-\udfff]', value),
                    '字符串含控制字符、方向控制符或无效 Unicode')
        elif type(value) in (float, int):
            require(abs(value) <= 9007199254740991, '数值非有限或超出安全范围')
            # JSON Schema accepts 1.0 as an integer. Only report values and
            # their bounds can use decimal fractions, subject to field types.
            if type(value) is float:
                in_row = len(path) == 3 and path[:2] == ('results', None)
                bound = (len(path) == 4 and path[:2] == ('report', 'fields')
                         and path[3] in ('minimum', 'maximum'))
                require(in_row or bound, '整数必须使用整数字面量')
        elif isinstance(value, list):
            for item in value:
                check(item, (*path, None))
        elif isinstance(value, dict):
            for key, item in value.items():
                check(key)
                check(item, (*path, key))

    value = json.loads(raw.decode('utf-8'), object_pairs_hook=pairs)
    check(value)
    return value


def validate(validator, value):
    error = next(validator.iter_errors(value), None)
    if error:
        raise ValueError(f'{error.json_path} 不符合 {error.validator} 规则')


def parameters(manifest, supplied):
    specs = manifest['parameters']
    require(isinstance(supplied, dict) and supplied.keys() <= specs.keys(), '参数对象含未知键或类型错误')
    result = {}
    for name, spec in specs.items():
        require(name not in ('constructor', 'prototype'), '参数名保留')
        for value in (spec['default'], supplied.get(name, spec['default'])):
            if spec['type'] == 'integer':
                ok = type(value) is int and spec['minimum'] <= value <= spec['maximum']
            elif spec['type'] == 'enum':
                ok = value in spec['choices']
            else:
                ok = (isinstance(value, list) and value and all(v in spec['choices'] for v in value)
                      and len(set(value)) == len(value))
            require(ok, f'参数 {name} 或其默认值不合法')
        result[name] = supplied.get(name, spec['default'])
    require(len(json.dumps(result, separators=(',', ':')).encode()) <= 4096, '补齐默认值后参数超限')
    return result


def check_descriptor(doc):
    manifest = doc['manifest']
    if 'network.icmp' in manifest['permissions']:
        require(manifest['category'] == 'network' and manifest['permissions'] == ['network.icmp']
                and tuple(map(int, doc['metadata']['min_agent_version'].split('.'))) >= (0, 6, 0),
                'network.icmp 只允许网络插件单独声明，需 Agent 0.6.0 及以上')
    costs = {v for k, v in BUDGETS.items() if k in manifest['permissions']}
    require(costs == set(doc.get('cost', {})), 'cost 与权限不匹配')
    require(not costs or manifest['cache_ttl_sec'] == 0, '高开销任务禁止缓存')
    report = doc['report']
    fields, keys = report['fields'], report['row_key']
    require(report['min_rows'] <= report['max_rows'], '结果行数上下限颠倒')
    for name, field in fields.items():
        if field['type'] in NUMERIC:
            require(field['minimum'] <= field['maximum'], f'{name} 上下限颠倒')
            if field['type'] == 'integer':
                require(all(type(field[k]) is int for k in ('minimum', 'maximum')), f'{name} 需要整数边界')
    for key in keys:
        require(key in fields and fields[key]['type'] in ('integer', 'string', 'enum')
                and not fields[key].get('nullable'), '行键必须引用非空的整数、字符串或枚举')
    if 'coverage' in report:
        coverage = report['coverage']
        spec = manifest['parameters'].get(coverage['parameter'], {})
        require(keys == [coverage['field']] and spec.get('type') == 'enum_list', 'coverage 需要列表参数及单列行键')
        require(report['min_rows'] <= 1 and len(spec['choices']) <= report['max_rows'], 'coverage 超出允许行数')
        field = fields[keys[0]]
        for token in spec['choices']:
            if field['type'] == 'integer':
                require(re.fullmatch('0|[1-9][0-9]*', token), '整数行键需要规范十进制选项')
                token = int(token)
            check_value(field, token, keys[0])
    for view in doc['views']:
        kind = view['type']
        if kind == 'table':
            require(set(view['columns']) <= fields.keys(), '表格引用未知字段')
        elif kind == 'status':
            field = fields.get(view['field'], {})
            pos, neg = set(view['positive']), set(view['negative'])
            require(field.get('type') == 'enum' and pos.isdisjoint(neg)
                    and pos | neg <= set(field['choices']), '状态值重叠、越界或字段类型不符')
        else:
            if kind == 'chart':
                require(keys == [view['x']], '图表横轴必须是唯一行键')
            name = view['y'] if kind == 'chart' else view['field']
            require(fields.get(name, {}).get('type') in NUMERIC, '指标或纵轴必须引用数值字段')


def check_value(field, value, name):
    kind = field['type']
    if value is None:
        ok = field.get('nullable', False)
    elif kind in NUMERIC:
        ok = (type(value) in ((int,) if kind == 'integer' else (int, float))
              and field['minimum'] <= value <= field['maximum'])
    elif kind == 'string':
        ok = isinstance(value, str) and len(value) <= field['max_length']
    elif kind == 'enum':
        ok = value in field['choices']
    else:
        ok = type(value) is bool
    require(ok, f'结果字段 {name} 类型或取值不合法')


def check_report(doc, path, params, validator):
    manifest, spec = doc['manifest'], doc['report']
    raw = read(path, manifest['limits']['stdout_bytes'])
    require(raw.endswith(b'\n') and raw.count(b'\n') == 1 and b'\r' not in raw, '报告须单行并以 LF 结束')
    report = parse(raw)
    validate(validator, report)
    require(set(report) == set(validator.schema['required']), '报告顶层含额外字段')
    require(report['plugin'] == manifest['id'] and report['version'] == manifest['version'], '插件或版本不匹配')
    rows = report['results']
    require(spec['min_rows'] <= len(rows) <= spec['max_rows'], '报告行数越界')
    seen = set()
    for row in rows:
        require(row.keys() == spec['fields'].keys(), '报告行缺少字段或含额外字段')
        for name, field in spec['fields'].items():
            check_value(field, row[name], name)
        key = tuple(row[name] for name in spec['row_key'])
        require(key not in seen, '重复行键')
        seen.add(key)
    if 'coverage' in spec:
        coverage = spec['coverage']
        require([str(row[coverage['field']]) for row in rows] == params[coverage['parameter']],
                '结果未按顺序覆盖全部所选项')


def hex_file(path, length):
    raw = read(path, length + 1).removesuffix(b'\n')
    require(len(raw) == length and re.fullmatch(b'[a-f0-9]+', raw), f'{path.name} 十六进制格式错误')
    return bytes.fromhex(raw.decode('ascii'))


def verify_release(path, raw, manifest, public_key):
    """Return the exact verified bytes so publishers don't re-open mutable inputs."""
    key = Ed25519PublicKey.from_public_bytes(hex_file(public_key, 64))
    signature = hex_file(path.with_name(path.name + '.sig'), 128)
    key.verify(signature, b'nodepulse-plugin-v1.1\n' + raw)
    verified = {}
    for platform, item in manifest['artifacts'].items():
        binary = path.parent / 'dist' / f"{manifest['id']}-{platform}"
        payload = read(binary, 4194304)
        digest = hashlib.sha256(payload).hexdigest()
        require(len(payload) == item['bytes'] and digest == item['sha256'], f'{platform} 长度或摘要不匹配')
        if platform.startswith('linux-') or 'signature' in item:
            lines = ['nodepulse-release-v1', manifest['id'], manifest['version'],
                     str(manifest['schema_version']), platform, str(len(payload)), digest, '']
            key.verify(bytes.fromhex(item['signature']), '\n'.join(lines).encode())
        verified[platform] = payload
    return signature, verified


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    mode = cli.add_mutually_exclusive_group(required=True)
    mode.add_argument('--draft', type=Path)
    mode.add_argument('--release', type=Path)
    cli.add_argument('--key', type=Path, help='independently trusted Ed25519 public key in hex')
    cli.add_argument('--params', default='{}')
    cli.add_argument('--report', type=Path)
    args = cli.parse_args()
    if bool(args.release) != bool(args.key):
        cli.error('--release 与 --key 必须同时使用')
    schemas = validators()
    raw = read(args.draft or args.release, 32768)
    doc = parse(raw)
    validate(schemas['draft' if args.draft else 'plugin'], doc)
    check_descriptor(doc)
    require(len(args.params.encode()) <= 4096, '参数超限')
    params = parameters(doc['manifest'], parse(args.params.encode()))
    if args.release:
        verify_release(args.release, raw, doc['manifest'], args.key)
    if args.report:
        check_report(doc, args.report, params, schemas['report'])
    checked = '草稿' if args.draft else '发布描述、制品及签名'
    print(doc['manifest']['id'], checked + ('和样本报告' if args.report else '') + '校验通过')


if __name__ == '__main__':
    try:
        main()
    except (ValueError, OSError, InvalidSignature, RecursionError) as error:
        sys.exit(f'校验失败　{error or "签名无效"}')
