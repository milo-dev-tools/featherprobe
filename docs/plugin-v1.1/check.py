"""Offline reference checks for FeatherProbe plugin authors. Never executes a plugin."""
import argparse
import hashlib
import ipaddress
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
           'cpu.benchmark': 'cpu_threads', 'cpu.multithread': 'cpu_threads'}
NUMERIC = ('integer', 'number')
SPEED_COMMUNITY = ('community_hk community_tokyo community_sg community_la community_fra community_uk '
                   'community_us community_fi').split()
SPEED_CONTROL = 'pilot_denied lease_invalid quota_exceeded node_busy pool_unavailable'.split()
SPEED_NODE = ['ticket_rejected', 'node_limited']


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
    if manifest.get('id') == 'featherprobe-regionspeed':
        if any(t in SPEED_COMMUNITY for t in result['targets']):
            require(len(result['targets']) == 1 and result['direction'] == 'download' and result['ip'] in ('auto', '4'),
                    '社区测速需单选一个地点，仅支持 IPv4 下载')
        require(result['network_mib'] >= len(result['targets']) * (2 if result['direction'] == 'both' else 1),
                '每个地点和方向需要至少 1 MiB')
    if 'cpu.multithread' in manifest['permissions']:
        require(result['cpu_threads'] == 1 or 'cpu' in result['items'], '多线程需选择 CPU')
        require(result['memory_mode'] == 'copy' or 'memory' in result['items'], '内存深测需选择内存')
    require(len(json.dumps(result, separators=(',', ':')).encode()) <= 4096, '补齐默认值后参数超限')
    return result


ROUTE_LINES = {4134: 'ct163', 4809: 'cn2', 4837: 'cu4837', 9929: 'cu9929', 10099: 'cug',
               58453: 'cmi', 58807: 'cmin2', 9808: 'cmnet', 4538: 'cernet'}


def check_tcp_route(doc):
    """Reserve this permission for one fixed set of destinations and budgets."""
    m, spec = doc['manifest'], doc['report']
    regions, carriers = ['bj', 'sh', 'gd', 'sc'], ['ct', 'cu', 'cm']
    require(m['id'] == 'featherprobe-tcproute' and m['version'] == '0.1.0' and m['category'] == 'network'
            and m['name'] == 'TCP 回程线路检测' and m['permissions'] == ['network.tcp_route']
            and doc['metadata']['author'] == 'FeatherProbe' and doc['metadata']['min_agent_version'] == '0.13.0'
            and 'cost' not in doc and m['cache_ttl_sec'] == 300 and m['limits'] == {
                'timeout_sec': 75, 'stdout_bytes': 65536, 'stderr_bytes': 1024,
                'memory_mib': 32, 'min_interval_sec': 120,
            } and m['parameters'] == {
                'region': {'type': 'enum', 'choices': regions, 'default': 'bj'},
                'carriers': {'type': 'enum_list', 'choices': carriers, 'default': carriers},
                'ip': {'type': 'enum', 'choices': ['4', '6'], 'default': '4'},
                'rounds': {'type': 'integer', 'minimum': 1, 'maximum': 3, 'default': 2},
                'max_hops': {'type': 'integer', 'minimum': 1, 'maximum': 25, 'default': 24},
                'timeout_ms': {'type': 'integer', 'minimum': 100, 'maximum': 800, 'default': 500},
            }, 'network.tcp_route 仅供官方 TCP 回程线路检测 0.1.0，权限和预算须匹配')
    fields = {k: {a: b for a, b in v.items() if a != 'label'} for k, v in spec['fields'].items()}
    statuses = ('hop timeout unknown reached refused unreachable dns_failed no_public_address '
                'unavailable no_listener deadline').split()
    require(spec['row_key'] == ['target', 'round', 'hop'] and 'coverage' not in spec
            and spec['min_rows'] == 1 and spec['max_rows'] == 225 and fields == {
                'target': {'type': 'enum', 'choices': [r + '_' + c for r in regions for c in carriers]},
                'ip': {'type': 'enum', 'choices': ['4', '6']},
                'round': {'type': 'integer', 'minimum': 1, 'maximum': 3},
                'hop': {'type': 'integer', 'minimum': 1, 'maximum': 25},
                'address': {'type': 'string', 'max_length': 39, 'nullable': True},
                'rtt_ms': {'type': 'number', 'minimum': 0, 'maximum': 75000, 'unit': 'ms', 'nullable': True},
                'asn': {'type': 'integer', 'minimum': 1, 'maximum': 4294967295, 'nullable': True},
                'country': {'type': 'string', 'max_length': 2, 'nullable': True},
                'status': {'type': 'enum', 'choices': statuses},
                'line': {'type': 'enum', 'choices': [*ROUTE_LINES.values(), 'unknown']},
            }, 'TCP 回程报告结构与审核版本不符')


def check_tcp_hops(rows, params):
    pos = 0
    for carrier in params['carriers']:
        target = params['region'] + '_' + carrier
        begin, peer = pos, None
        for n in range(1, params['rounds'] + 1):
            for hop in range(1, params['max_hops'] + 1):
                require(pos < len(rows), 'TCP 回程缺少目标、轮次或跳点')
                row = rows[pos]
                pos += 1
                require((row['target'], row['ip'], row['round'], row['hop']) == (target, params['ip'], n, hop),
                        'TCP 回程目标、地址族、轮次或跳数不符')
                status, addr, rtt = row['status'], row['address'], row['rtt_ms']
                end = status in ('reached', 'refused')
                require((addr is None) == (rtt is None) and (status == 'unreachable' or
                        (addr is not None) == (end or status == 'hop')), 'TCP 回程响应地址与延迟不符')
                require(row['country'] is None or (row['asn'] is not None and re.fullmatch('[A-Z]{2}', row['country'])),
                        'TCP 回程 AS 登记地无效')
                if addr is None:
                    require(row['asn'] is None, '无地址的跳点不能标 AS')
                else:
                    address = ipaddress.ip_address(addr)
                    require(str(address) == addr and str(address.version) == params['ip'] and '%' not in addr
                            and not address.is_multicast and not address.is_loopback and not address.is_unspecified
                            and not getattr(address, 'ipv4_mapped', None) and round(rtt, 2) == rtt,
                            'TCP 回程地址或 RTT 格式不符')
                    if end or row['asn'] is not None:
                        require(address.is_global and (address.version == 4 or int(address) >> 125 == 1),
                                'TCP 回程终点和 AS 归属仅适用于公网地址')
                    if end:
                        require(peer is None or peer == addr, '同一目标的多轮终点必须一致')
                        peer = addr
                if status in ('dns_failed', 'no_public_address', 'no_listener'):
                    require(hop == 1, 'TCP 回程准备失败只能在首跳报告')
                if status not in ('hop', 'timeout', 'unknown'):
                    break
        for row in rows[begin:pos]:
            transit = row['status'] == 'hop' and row['address'] != peer
            line = ROUTE_LINES.get(row['asn'], 'unknown') if transit else 'unknown'
            require(row['line'] == line, 'TCP 线路标签必须来自中间跳 AS')
    require(pos == len(rows), 'TCP 回程报告含多余跳点')


def check_region_speed(doc):
    m, spec = doc['manifest'], doc['report']
    targets = 'cloudflare tokyo frankfurt los_angeles cn_north cn_east cn_south'.split()
    directions = ['download', 'upload']
    pool = m['version'] == '0.2.0'
    if pool:
        targets.extend(SPEED_COMMUNITY)
    require(m['name'] == '分地区测速' and (pool or m['version'] == '0.1.0') and m['category'] == 'network'
            and m['permissions'] == ['network.bulk'] and m['cache_ttl_sec'] == 0
            and doc['metadata']['min_agent_version'] == ('0.16.0' if pool else '0.13.0')
            and doc['metadata']['author'] == 'FeatherProbe' and doc.get('cost') == {'network_bytes': 100 << 20}
            and m['limits'] == {'timeout_sec': 90, 'memory_mib': 32, 'min_interval_sec': 600,
                                **({'community_min_interval_sec': 0} if pool else {}),
                                'stdout_bytes': 16384, 'stderr_bytes': 1024}
            and m['parameters'] == {
                'targets': {'type': 'enum_list', 'choices': targets, 'default': ['cloudflare']},
                'direction': {'type': 'enum', 'choices': ['both', *directions], 'default': 'both'},
                'ip': {'type': 'enum', 'choices': ['auto', '4', '6'], 'default': 'auto'},
                'network_mib': {'type': 'integer', 'minimum': 10, 'maximum': 100, 'default': 10},
            }, '分地区测速参数、权限或上限不符合审核版本')
    fields = {k: {a: b for a, b in v.items() if a != 'label'} for k, v in spec['fields'].items()}
    reasons = ('none dns_failed no_public_address timeout connection_failed tls_error '
               'http_error invalid_response transfer_failed unavailable').split()
    if pool:
        reasons.extend(SPEED_CONTROL + SPEED_NODE)
    require(spec['row_key'] == ['target', 'direction'] and 'coverage' not in spec
            and spec['min_rows'] == 1 and spec['max_rows'] == 14 and fields == {
                'target': {'type': 'enum', 'choices': targets},
                'direction': {'type': 'enum', 'choices': directions},
                'ip': {'type': 'enum', 'choices': ['4', '6', 'unknown']},
                'status': {'type': 'enum', 'choices': ['ok', 'partial', 'failed']},
                'reason': {'type': 'enum', 'choices': reasons},
                'samples': {'type': 'integer', 'minimum': 0, 'maximum': 13, 'unit': 'count'},
                'bytes': {'type': 'integer', 'minimum': 0, 'maximum': 100 << 20, 'unit': 'bytes'},
                'elapsed_ms': {'type': 'integer', 'minimum': 0, 'maximum': 90000, 'unit': 'ms'},
                'mbps': {'type': 'number', 'minimum': 0, 'maximum': 10**12, 'nullable': True},
            }, '分地区测速报告结构不符')


def check_speed_results(report, params):
    rows = report['results']
    directions = ['download', 'upload'] if params['direction'] == 'both' else [params['direction']]
    require([(r['target'], r['direction']) for r in rows] ==
            [(t, d) for t in params['targets'] for d in directions], '测速报告没有按顺序覆盖所选地点和方向')
    require(sum(r['elapsed_ms'] for r in rows) <= report['duration_ms'] <= 90000, '测速用时异常')
    per = params['network_mib'] // len(rows)
    samples = max((per + 7) // 8, min(3, per))
    size, extra = divmod(per, samples)

    def cumulative(n):
        return (size * n + min(n, extra)) << 20

    families = {}
    for r in rows:
        n, ip, reason = r['samples'], r['ip'], r['reason']
        require(n <= samples and cumulative(n) <= r['bytes'] <= cumulative(min(n + 1, samples))
                and (not r['bytes'] or r['elapsed_ms'] > 0), '测量样本数或负载超出本方向预算')
        require(r['status'] == ('ok' if n == samples else 'partial' if n else 'failed')
                and (reason == 'none') == (n == samples)
                and (r['mbps'] is not None and r['mbps'] > 0 if n else r['mbps'] is None),
                '样本、状态与吞吐矛盾')
        require(families.setdefault(r['target'], ip) == ip
                and (reason != 'unavailable' or r['target'].startswith('cn_')), '测速点类型或协议不符')
        pool = r['target'] in SPEED_COMMUNITY
        require(not pool or ip != '6', '社区测速仅支持 IPv4')
        if reason in SPEED_CONTROL:
            require(pool and ip == 'unknown', '调度失败不能报告已连接')
        if reason in SPEED_NODE:
            require(pool and ip == '4', '仅已连接的社区测速节点可返回此错误')
        if ip == 'unknown':
            require(not r['bytes'] and (reason in SPEED_CONTROL or
                    reason in ('timeout', 'dns_failed', 'no_public_address', 'unavailable')),
                    '协议未知时不允许报告已传输负载')
        else:
            require(params['ip'] in ('auto', ip) and reason not in ('dns_failed', 'no_public_address', 'unavailable'),
                    '测速协议与请求或检测状态不匹配')


def check_mailcheck(doc):
    m, spec = doc['manifest'], doc['report']
    require(m['id'] == 'featherprobe-mailcheck' and m['name'] == '邮件可用性'
            and m['version'] == '0.1.0' and m['category'] == 'network' and 'cost' not in doc
            and m['permissions'] == ['network.https', 'network.smtp'] and m['cache_ttl_sec'] == 300
            and doc['metadata']['min_agent_version'] == '0.13.0' and doc['metadata']['author'] == 'FeatherProbe'
            and m['limits'] == {'timeout_sec': 60, 'memory_mib': 32, 'min_interval_sec': 300,
                                'stdout_bytes': 16384, 'stderr_bytes': 1024}
            and m['parameters'] == {
                'checks': {'type': 'enum_list', 'choices': ['smtp', 'dns', 'reputation'], 'default': ['smtp']},
                'ip': {'type': 'enum', 'choices': ['4', '6', 'both'], 'default': '4'},
            }, 'network.smtp 仅供官方邮件可用性 0.1.0 按审核参数和预算使用')
    fields = {k: {a: b for a, b in v.items() if a != 'label'} for k, v in spec['fields'].items()}
    reasons = ('none dns_failed no_public_address timeout refused connection_failed tls_error no_greeting '
               'invalid_response smtp_temporary smtp_rejected http_error rate_limited response_limit '
               'address_mismatch dns_error no_ptr forward_mismatch multiple_ptr incomplete flagged deadline').split()
    signal = {'type': 'enum', 'choices': ['hit', 'clear', 'unknown'], 'nullable': True}
    require(spec['row_key'] == ['kind', 'ip'] and 'coverage' not in spec
            and spec['min_rows'] == 1 and spec['max_rows'] == 10 and fields == {
                'kind': {'type': 'enum', 'choices': ['office25', 'gmail465', 'office587', 'dns', 'reputation']},
                'ip': {'type': 'enum', 'choices': ['4', '6']},
                'status': {'type': 'enum', 'choices': ['ok', 'notice', 'partial', 'unavailable']},
                'source': {'type': 'enum', 'choices': ['office', 'gmail', 'ipify', 'google', 'ipto']},
                'reason': {'type': 'enum', 'choices': reasons},
                'tcp_ms': {'type': 'integer', 'minimum': 0, 'maximum': 60000, 'nullable': True},
                'tls': {'type': 'enum', 'choices': ['verified', 'failed'], 'nullable': True},
                'code': {'type': 'integer', 'minimum': 100, 'maximum': 599, 'nullable': True},
                'ptr': {'type': 'enum', 'choices': ['confirmed', 'mismatch', 'missing', 'unverified'], 'nullable': True},
                'blocklist': signal, 'abuse': signal,
            }, '邮件可用性报告结构不符')


def check_mail_results(report, params):
    rows = report['results']
    smtp = ['office25', 'gmail465', 'office587']
    families = ['4', '6'] if params['ip'] == 'both' else [params['ip']]
    expected = [(kind, ip) for check in params['checks'] for ip in families
                for kind in (smtp if check == 'smtp' else [check])]
    require([(r['kind'], r['ip']) for r in rows] == expected, '邮件报告未按顺序覆盖检测项和地址族')
    require(sum(r['tcp_ms'] or 0 for r in rows) <= report['duration_ms'] <= 60000, '邮件检测耗时不符')
    common = {'dns_failed', 'no_public_address', 'timeout', 'connection_failed', 'deadline'}
    http = common | {'tls_error', 'http_error', 'rate_limited', 'invalid_response', 'response_limit'}
    dns_errors = http | {'dns_error'}
    egress = {}
    for r in rows:
        ip, source, status, reason = r['ip'], r['source'], r['status'], r['reason']
        code, tls, ptr = r['code'], r['tls'], r['ptr']
        signals = [r['blocklist'], r['abuse']]
        outcome = (status, reason)
        if r['kind'] in smtp:
            implicit = r['kind'] == 'gmail465'
            require(source == ('gmail' if implicit else 'office') and ptr is None and signals == [None, None],
                    'SMTP 来源或字段不符')
            if r['tcp_ms'] is None:
                require(status == 'unavailable' and reason in common | {'refused'} and code is tls is None,
                        '未建连时不能断言欢迎响应或 TLS 结果')
            elif implicit and tls == 'failed':
                require(status == 'partial' and reason in ('tls_error', 'timeout', 'deadline') and code is None,
                        '隐式 TLS 失败时不应有欢迎响应')
            else:
                require(tls == ('verified' if implicit else None), 'TLS 证据与服务不一致')
                if code is None:
                    require(status == 'partial' and reason in ('no_greeting', 'timeout', 'invalid_response',
                                                               'connection_failed', 'deadline'), '欢迎响应异常')
                else:
                    require((code == 220 and outcome == ('ok', 'none')) or
                            (code >= 400 and outcome == ('notice', 'smtp_temporary' if code < 500 else 'smtp_rejected')),
                            'SMTP 结论与状态码不符')
            continue

        require(r['tcp_ms'] is tls is code is None, '外部查询不应含 SMTP 字段')
        failure = reason if source == 'ipify' else None
        require(egress.setdefault(ip, failure) == failure, '同族出口查询结果矛盾')
        if source == 'ipify':
            require(status == 'unavailable' and reason in http and ptr is None and signals == [None, None],
                    '出口查询失败不能附带外部证据')
        elif r['kind'] == 'dns':
            require(source == 'google' and signals == [None, None], '反向解析来源或字段不符')
            if ptr is None:
                require(status == 'unavailable' and reason in dns_errors, '反向解析失败原因不符')
            elif ptr == 'unverified':
                require(status == 'partial' and reason in dns_errors | {'multiple_ptr'}, '未核实正向解析')
            else:
                require(outcome == {'confirmed': ('ok', 'none'), 'missing': ('notice', 'no_ptr'),
                                    'mismatch': ('notice', 'forward_mismatch')}[ptr], '正反向解析结论矛盾')
        else:
            require(source == 'ipto' and ptr is None, '一般信誉来源或字段不符')
            if status == 'unavailable':
                require(reason in http | {'address_mismatch'} and signals == [None, None], '来源不可用时无信誉结论')
            else:
                require(None not in signals and (ip == '4' or 'clear' not in signals), '信誉信号不足')
                expected_outcome = (('notice', 'flagged') if 'hit' in signals else
                                    ('partial', 'incomplete') if 'unknown' in signals else ('ok', 'none'))
                require(outcome == expected_outcome, '信誉结论与来源证据不符')


def check_netdiag(doc):
    m, spec = doc['manifest'], doc['report']
    require(m['id'] == 'featherprobe-netdiag' and m['name'] == '网络环境诊断'
            and m['version'] == '0.1.0' and m['category'] == 'network' and 'cost' not in doc
            and m['permissions'] == ['system.read', 'network.https', 'network.stun'] and m['cache_ttl_sec'] == 120
            and doc['metadata']['min_agent_version'] == '0.13.0' and doc['metadata']['author'] == 'FeatherProbe'
            and m['limits'] == {'timeout_sec': 60, 'memory_mib': 32, 'min_interval_sec': 120,
                                'stdout_bytes': 16384, 'stderr_bytes': 1024}
            and m['parameters'] == {
                'checks': {'type': 'enum_list', 'choices': ['local', 'bgp', 'nat'], 'default': ['local']},
                'ip': {'type': 'enum', 'choices': ['both', '4', '6'], 'default': 'both'},
            }, 'network.stun 仅供官方网络环境诊断 0.1.0 按审核参数和预算使用')
    fields = {k: {a: b for a, b in v.items() if a != 'label'} for k, v in spec['fields'].items()}
    reasons = ('none missing denied invalid_data unsupported dns_failed no_public_address timeout connection_failed '
               'tls_error http_error rate_limited invalid_response response_limit no_route multiple_origins '
               'no_neighbor no_reply single_reply source_changed local_unavailable deadline').split()
    require(spec['row_key'] == ['kind', 'ip', 'rank'] and 'coverage' not in spec
            and spec['min_rows'] == 1 and spec['max_rows'] == 13 and fields == {
                'kind': {'type': 'enum', 'choices': ['congestion', 'available', 'qdisc', 'bgp', 'neighbor', 'nat']},
                'ip': {'type': 'enum', 'choices': ['system', '4', '6']},
                'rank': {'type': 'integer', 'minimum': 0, 'maximum': 3},
                'status': {'type': 'enum', 'choices': ['ok', 'partial', 'unavailable']},
                'source': {'type': 'enum', 'choices': ['procfs', 'ipify', 'ripe', 'stun', 'cloudflare', 'google']},
                'reason': {'type': 'enum', 'choices': reasons},
                'value': {'type': 'string', 'max_length': 128, 'nullable': True},
                'asn': {'type': 'integer', 'minimum': 1, 'maximum': 4294967294, 'nullable': True},
                'samples': {'type': 'integer', 'minimum': 0, 'maximum': 100000},
                'translation': {'type': 'enum', 'choices': ['unchanged', 'translated', 'unknown'], 'nullable': True},
                'mapping': {'type': 'enum', 'choices': ['stable', 'changed', 'unknown'], 'nullable': True},
            }, '网络环境诊断报告结构不符')


def check_netdiag_results(report, params):
    rows = report['results']
    require(report['duration_ms'] <= 60000, '网络环境诊断超时')
    local = ['congestion', 'available', 'qdisc']
    families = ['4', '6'] if params['ip'] == 'both' else [params['ip']]
    common = {'dns_failed', 'no_public_address', 'timeout', 'connection_failed', 'invalid_response', 'deadline'}
    expected = [pair for check in params['checks'] for pair in
                ([(key, 'system') for key in local] if check == 'local' else [(check, ip) for ip in families])]
    i = 0
    for kind, ip in expected:
        require(i < len(rows) and (rows[i]['kind'], rows[i]['ip'], rows[i]['rank']) == (kind, ip, 0),
                '报告未按顺序覆盖所选检测和地址族')
        r = rows[i]
        i += 1
        source, status, reason, count = r['source'], r['status'], r['reason'], r['samples']
        if kind != 'nat':
            require(r['translation'] is None and r['mapping'] is None, '映射证据位置不符')
        if kind in local:
            require(source == 'procfs' and not count and r['asn'] is None, '本机来源或字段不符')
            if status == 'unavailable':
                require(r['value'] is None and reason in ('missing', 'denied', 'invalid_data', 'unsupported', 'deadline'),
                        '本机诊断失败原因不符')
            else:
                words = (r['value'] or '').split(' ')
                require(status == 'ok' and reason == 'none' and (kind == 'available' or len(words) == 1)
                        and len(set(words)) == len(words) and all(re.fullmatch('[A-Za-z0-9][A-Za-z0-9_-]{0,31}', w)
                                                               for w in words), '本机设置不合法')
        elif kind == 'nat':
            trans, mapping = r['translation'], r['mapping']
            known = trans in ('translated', 'unchanged')
            require(r['asn'] is None and r['value'] is None, '映射含无关字段')
            if status == 'ok':
                valid = source == 'stun' and count == 2 and reason == 'none' and known and (
                    mapping == 'stable' or (mapping == 'changed' and trans == 'translated'))
            elif status == 'partial' and reason == 'single_reply':
                valid = source in ('cloudflare', 'google') and count == 1 and known and mapping == 'unknown'
            else:
                valid = source == 'stun' and trans == mapping == 'unknown' and (
                    (status == 'partial' and reason == 'source_changed' and count == 2) or
                    (status == 'unavailable' and not count and reason in common | {'no_reply', 'local_unavailable'}))
            require(valid, 'STUN 应答与映射结论矛盾')
        else:
            require(r['value'] is None, '路由含无关字段')
            if status == 'unavailable':
                errors = common | {'tls_error', 'http_error', 'rate_limited', 'response_limit'}
                if source == 'ripe':
                    errors.update(('no_route', 'multiple_origins'))
                require(source in ('ripe', 'ipify') and reason in errors and not count and r['asn'] is None,
                        'BGP 失败原因或来源不符')
                continue
            start = i
            while i < len(rows) and rows[i]['kind'] == 'neighbor':
                i += 1
            group = rows[start-1:i]
            asns = {n['asn'] for n in group}
            require(len(asns) == len(group) and all(n and n != 23456 and (n < 64496 or 131072 <= n < 4200000000)
                                                    for n in asns), 'AS 号无效或重复')
            require(source == 'ripe' and count and sum(n['samples'] for n in group[1:]) <= count
                    and (status, reason) == (('ok', 'none') if i > start else ('partial', 'no_neighbor')),
                    '起源与相邻路径样本数不符')
            for rank, n in enumerate(group[1:], 1):
                prev = group[rank-1]
                require(n['ip'] == ip and n['rank'] == rank and n['source'] == 'ripe' and n['status'] == 'ok'
                        and n['reason'] == 'none' and n['samples'] and n['value'] is n['translation'] is n['mapping'] is None
                        and (rank == 1 or (-prev['samples'], prev['asn']) < (-n['samples'], n['asn'])),
                        '相邻 AS 样本或排序异常')
    require(i == len(rows), '网络环境诊断含多余行')


def check_descriptor(doc):
    manifest = doc['manifest']
    if 'network.smtp' in manifest['permissions'] or manifest['id'] == 'featherprobe-mailcheck':
        check_mailcheck(doc)
    if 'network.stun' in manifest['permissions'] or manifest['id'] == 'featherprobe-netdiag':
        check_netdiag(doc)
    if manifest['id'] == 'featherprobe-regionspeed':
        check_region_speed(doc)
    if 'network.tcp_route' in manifest['permissions'] or manifest['id'] == 'featherprobe-tcproute':
        check_tcp_route(doc)
    if 'network.tcp_connect' in manifest['permissions'] or manifest['id'] == 'featherprobe-trinet':
        require(manifest['category'] == 'network' and manifest['permissions'] == ['network.tcp_connect']
                and manifest['id'] == 'featherprobe-trinet' and manifest['version'] == '0.1.0'
                and doc['metadata']['min_agent_version'] == '0.13.0'
                and doc['metadata']['author'] == 'FeatherProbe',
                'network.tcp_connect 仅供官方全国三网质量 0.1.0 单独声明，需 Agent 0.13.0')
    if 'network.icmp' in manifest['permissions']:
        require(manifest['category'] == 'network' and manifest['permissions'] == ['network.icmp']
                and tuple(map(int, doc['metadata']['min_agent_version'].split('.'))) >= (0, 6, 0),
                'network.icmp 只允许网络插件单独声明，需 Agent 0.6.0 及以上')
    if 'cpu.multithread' in manifest['permissions'] or (
            manifest['id'] == 'featherprobe-benchmark' and manifest['version'] == '0.4.0'):
        params = manifest['parameters']
        require(manifest['id'] == 'featherprobe-benchmark' and manifest['version'] == '0.4.0'
                and manifest['category'] == 'benchmark' and doc['metadata']['min_agent_version'] == '0.13.0'
                and doc['metadata']['author'] == 'FeatherProbe' and manifest['permissions'] == [
                    'cpu.benchmark', 'disk.temporary', 'system.read', 'network.bulk', 'cpu.multithread']
                and doc.get('cost', {}).get('cpu_threads') == 4
                and params.get('items', {}).get('choices') == ['cpu', 'memory', 'disk', 'network']
                and params.get('cpu_threads') == {'type': 'integer', 'minimum': 1, 'maximum': 4, 'default': 1}
                and params.get('memory_mode') == {'type': 'enum', 'choices': ['copy', 'deep'], 'default': 'copy'},
                'cpu.multithread 仅供官方硬件测评 0.4.0 在每次另行确认后使用')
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
    if manifest['id'] == 'featherprobe-regionspeed':
        check_speed_results(report, params)
    if manifest['id'] == 'featherprobe-netdiag':
        check_netdiag_results(report, params)
    if manifest['id'] == 'featherprobe-mailcheck':
        check_mail_results(report, params)
    if manifest['id'] == 'featherprobe-tcproute':
        require(report['duration_ms'] <= 75000, 'TCP 回程报告超时')
        check_tcp_hops(rows, params)
    if manifest['id'] == 'featherprobe-trinet':
        # v1.1 coverage expresses only a single dimension. The TCP matrix
        # must match the requested product, including the chosen family.
        require(isinstance(params.get('regions'), list) and isinstance(params.get('carriers'), list)
                and params.get('ip') in ('4', '6') and params.get('samples') in (3, 4, 5),
                '三网检测参数不完整')
        expected = [(region, carrier, params['ip'])
                    for region in params['regions'] for carrier in params['carriers']]
        require([(r.get('region'), r.get('carrier'), r.get('ip')) for r in rows] == expected,
                '三网报告未按顺序覆盖所选地区、运营商和地址族')
        for row in rows:
            counts = [row.get(k) for k in ('successful', 'timeouts', 'refused', 'unreachable')]
            require(all(type(v) is int and v >= 0 for v in counts) and type(row.get('attempts')) is int
                    and sum(counts) == row['attempts'] <= params['samples'], '三网采样次数不符')


def hex_file(path, length):
    raw = read(path, length + 1).removesuffix(b'\n')
    require(len(raw) == length and re.fullmatch(b'[a-f0-9]+', raw), f'{path.name} 十六进制格式错误')
    return bytes.fromhex(raw.decode('ascii'))


def verify_release(path, raw, manifest, public_key):
    """Return the exact verified bytes so publishers don't re-open mutable inputs."""
    key = Ed25519PublicKey.from_public_bytes(hex_file(public_key, 64))
    signature = hex_file(path.with_name(path.name + '.sig'), 128)
    key.verify(signature, b'featherprobe-plugin-v1.1\n' + raw)
    verified = {}
    for platform, item in manifest['artifacts'].items():
        binary = path.parent / 'dist' / f"{manifest['id']}-{platform}"
        payload = read(binary, 4194304)
        digest = hashlib.sha256(payload).hexdigest()
        require(len(payload) == item['bytes'] and digest == item['sha256'], f'{platform} 长度或摘要不匹配')
        if platform.startswith('linux-') or 'signature' in item:
            lines = ['featherprobe-release-v1', manifest['id'], manifest['version'],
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
