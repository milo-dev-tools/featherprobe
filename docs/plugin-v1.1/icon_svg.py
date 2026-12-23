"""Shared by submission checks and the publisher. Validate the exact bytes to sign."""
import re


MAX_ICON_BYTES = 16 * 1024
_SHAPES = {
    "svg": {"viewBox", "xmlns", "width", "height"},
    "g": set(),
    "path": {"d"},
    "circle": {"cx", "cy", "r"},
    "ellipse": {"cx", "cy", "rx", "ry"},
    "rect": {"x", "y", "width", "height", "rx", "ry"},
    "line": {"x1", "x2", "y1", "y2"},
    "polyline": {"points"},
    "polygon": {"points"},
}
_STYLES = {
    "stroke-linejoin": {"round", "bevel", "miter"},
    "stroke-linecap": {"round", "butt", "square"},
    "fill-rule": {"evenodd", "nonzero"},
}
_COMMANDS = {"M": 2, "L": 2, "H": 1, "V": 1, "C": 6, "S": 4, "Q": 4, "T": 2, "A": 7, "Z": 0}


def _require(test, message):
    if not test:
        raise ValueError("icon.svg " + message)


def _number(value, low=-4096, high=4096):
    _require(re.fullmatch(r"[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)", value)
             and low <= float(value) <= high, f"需要 {low} 至 {high} 的十进制数字")


def _numbers(value):
    args = value.replace(",", " ").replace("-", " -").replace("+", " +").split()
    for arg in args:
        _number(arg)
    return args


def _path(value):
    parts = re.split("([a-zA-Z])", value.strip())
    _require(len(parts) >= 3 and not parts[0] and parts[1] in ("M", "m"), "路径需以 M 或 m 开头")
    for command, params in zip(parts[1::2], parts[2::2]):
        count = _COMMANDS.get(command.upper())
        _require(count is not None, "路径指令不受支持")
        args = _numbers(params)
        _require((args and len(args) % count == 0) if count else not args, "路径参数数量不正确")
        if command in ("A", "a"):
            _require(all(flag in ("0", "1") for flag in args[3::7] + args[4::7]), "圆弧标志只能为 0 或 1")


def _attributes(tag, attrs):
    if tag == "svg":
        _require(attrs.get("xmlns") == "http://www.w3.org/2000/svg" and attrs.get("viewBox") == "0 0 64 64",
                 "请使用标准 SVG 命名空间和 0 0 64 64 画布")
        size = attrs.get("width")
        _require(size == attrs.get("height") and
                 (size is None or (re.fullmatch("[0-9]{1,4}", size) and 1 <= int(size) <= 1024)),
                 "可省略宽高，或将两者设为相同的 1 至 1024 的整数")
    for name, value in attrs.items():
        if name in _STYLES:
            _require(value in _STYLES[name], "描边或填充方式不受支持")
        elif name in ("fill", "stroke"):
            _require(re.fullmatch("none|#[a-fA-F0-9]{3}(?:[a-fA-F0-9]{3})?", value), "只接受 #RGB、#RRGGBB 或 none")
        elif name in ("opacity", "stroke-opacity", "fill-opacity"):
            _number(value, 0, 1)
        elif name == "stroke-width":
            _number(value, 0, 64)
        else:
            _require(name in _SHAPES[tag], "包含不受支持的属性")
            if tag != "svg" and name not in ("d", "points"):
                _number(value, 0 if name in ("width", "height", "r", "rx", "ry") else -4096)
    if tag == "path":
        _path(attrs.get("d", ""))
    elif tag in ("polygon", "polyline"):
        n = len(_numbers(attrs.get("points", "")))
        _require(n % 2 == 0 and n >= (6 if tag == "polygon" else 4), "请提供完整的顶点坐标")
    elif tag in ("rect", "ellipse", "circle"):
        dimensions = {"rect": ("width", "height"), "ellipse": ("rx", "ry"), "circle": ("r",)}
        _require(all(float(attrs.get(k, "0")) > 0 for k in dimensions[tag]), "请声明正值的尺寸或半径")


def validate_icon(data: bytes) -> bytes:
    """Allow a bounded tree of static shapes. No rewriting or external lookups."""
    _require(isinstance(data, bytes) and 0 < len(data) <= MAX_ICON_BYTES, "须为非空文件，最大 16 KiB")
    # Reject directives and entities before parsing. Disallow NUL to exclude
    # UTF-16/32 autodetection and keep attribute names literal (no namespace aliases).
    _require(data.isascii() and not any(x in data for x in (b"\0", b"<?", b"<!", b"&")),
             "只接受 ASCII 子集，请移除 XML 声明、指令、注释和实体")
    stack = []
    elements = drawings = 0

    def start(tag, attrs):
        nonlocal elements, drawings
        elements += 1
        _require(elements <= 128 and len(stack) < 8, "最多 128 个元素、8 层嵌套")
        _require(tag in _SHAPES and (tag == "svg") == (not stack), "只允许单个 svg 根元素、g 和基本图形")
        _require(not stack or stack[-1] in ("svg", "g"), "图形内不能包含子元素")
        _attributes(tag, attrs)
        stack.append(tag)
        if tag not in ("svg", "g"):
            drawings += 1

    try:
        from xml.parsers import expat
    except ImportError as error:
        raise ValueError("校验 icon.svg 需要 Python 标准库 pyexpat，请检查本机 Python 安装") from error
    parser = expat.ParserCreate("UTF-8")
    parser.StartElementHandler = start
    parser.EndElementHandler = lambda tag: stack.pop()
    parser.CharacterDataHandler = lambda text: _require(not text.strip(), "不支持文本")
    try:
        parser.Parse(data, True)
    except expat.ExpatError as error:
        raise ValueError("icon.svg XML 格式错误") from error
    _require(drawings, "请至少提供一个图形")
    return data
