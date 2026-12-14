#!/usr/bin/env python3
"""An independent decoder of indexed-file format 2 (docs/contracts/indexed-file.md).

It shares no code with the TypeScript package: its own header, varint, page, key, canonical-JSON and payload
checks, and zlib for inflation. It checks every rule of sections 2 to 7 of a file of at most 64 MiB (the golden
vectors are a few KiB) and prints JSON: the record count, the levels and the SHA-256 digest of the records
(4-byte big-endian key length, key, 4-byte payload length, payload, for each record in order). It prints no key,
payload or row.

    python3 -I fwix2_decode.py FILE

Exit status 0 when the file is valid; 1 with "refused: <rule>" on stderr when it breaks a rule.

The text check uses the pinned repertoire (unicode-assigned.json) and Python's own NFC data. NFC is exact for
the vectors with any Python 3 (they hold no character newer than Unicode 6); for other files use a Python whose
unicodedata is Unicode 15.1 or later (3.13+).
"""

import bisect
import hashlib
import json
import math
import os
import re
import struct
import sys
import unicodedata
import zlib

HEADER = 96
WINDOW = 65536
MAX_BLOCK = 1048576
MAX_ROOT = 262144
GZIP_HEADER = bytes([0x1F, 0x8B, 0x08, 0, 0, 0, 0, 0, 0, 0xFF])
SAFE = 2**53 - 1
MAX_INPUT = 64 * 1048576


class Bad(Exception):
    pass


def gzip_bound(n):
    return n + 5 * (n // 65535 + 1) + 18


def need(condition, message):
    if not condition:
        raise Bad(message)


# -- varints and cursors ---------------------------------------------------------------------------------------


class Cursor:
    def __init__(self, data, where):
        self.data = data
        self.pos = 0
        self.where = where

    def done(self):
        return self.pos == len(self.data)

    def varint(self):
        value = 0
        for i in range(8):
            need(self.pos < len(self.data), f"{self.where}: varint past the end")
            byte = self.data[self.pos]
            self.pos += 1
            value |= (byte & 0x7F) << (7 * i)
            if byte & 0x80 == 0:
                need(i == 0 or byte != 0, f"{self.where}: varint not shortest")
                need(value <= SAFE, f"{self.where}: varint above 2^53-1")
                return value
        raise Bad(f"{self.where}: varint longer than 8 bytes")

    def take(self, n):
        need(self.pos + n <= len(self.data), f"{self.where}: runs past its end")
        out = self.data[self.pos : self.pos + n]
        self.pos += n
        return out

    def key(self, width, longest):
        length = self.varint() if width == 0 else width
        need(1 <= length <= longest, f"{self.where}: key length")
        return self.take(length)


# -- gzip members --------------------------------------------------------------------------------------------


def gunzip(member, cap, where):
    need(len(member) >= 20, f"{where}: member shorter than 20")
    need(member[:10] == GZIP_HEADER, f"{where}: gzip header")
    crc, size = struct.unpack("<II", member[-8:])
    need(size <= cap, f"{where}: stated size over cap")
    need(len(member) <= gzip_bound(size), f"{where}: member larger than the bound of its size")
    inflater = zlib.decompressobj(-15)
    try:
        out = inflater.decompress(member[10:-8], cap + 1)
    except zlib.error as error:
        raise Bad(f"{where}: deflate: {error}")
    need(inflater.eof, f"{where}: deflate stream does not end")
    need(inflater.unused_data == b"" and inflater.unconsumed_tail == b"", f"{where}: bytes after deflate end")
    need(len(out) == size, f"{where}: inflated size")
    need(zlib.crc32(out) == crc, f"{where}: CRC-32")
    return out


# -- canonical JSON ------------------------------------------------------------------------------------------


class Num:
    def __init__(self, text):
        self.value = float(text)


def es_number(x):
    """ECMAScript Number::toString for a finite double."""
    need(math.isfinite(x), "number not finite")
    if x == 0:
        need(math.copysign(1.0, x) > 0, "-0")
        return "0"
    sign = "-" if x < 0 else ""
    digits, exponent = shortest_digits(abs(x))
    k = len(digits)
    n = exponent + k
    if k <= n <= 21:
        return sign + digits + "0" * (n - k)
    if 0 < n <= 21:
        return sign + digits[:n] + "." + digits[n:]
    if -6 < n <= 0:
        return sign + "0." + "0" * (-n) + digits
    e = n - 1
    exp = ("+" if e >= 0 else "-") + str(abs(e))
    if k == 1:
        return sign + digits + "e" + exp
    return sign + digits[0] + "." + digits[1:] + "e" + exp


def shortest_digits(x):
    """The shortest round-trip digits of x and the exponent such that x = digits * 10^exponent."""
    text = repr(x)
    mantissa, _, exp_text = text.partition("e")
    exponent = int(exp_text) if exp_text else 0
    whole, _, fraction = mantissa.partition(".")
    if fraction == "0":
        fraction = ""
    digits = (whole + fraction).lstrip("0")
    exponent -= len(fraction)
    stripped = digits.rstrip("0")
    exponent += len(digits) - len(stripped)
    return stripped, exponent


ESCAPES = {'"': '\\"', "\\": "\\\\", "\b": "\\b", "\f": "\\f", "\n": "\\n", "\r": "\\r", "\t": "\\t"}


def assigned_ranges():
    """The code points assigned in the pinned Unicode version (unicode-assigned.json, next to this file)."""
    with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "unicode-assigned.json")) as f:
        table = json.load(f)
    pairs = [tuple(int(x, 16) for x in r.split("-")) for r in table["assigned"].split(" ")]
    return [p[0] for p in pairs], [p[1] for p in pairs]


STARTS, ENDS = assigned_ranges()


def assigned(c):
    i = bisect.bisect_right(STARTS, ord(c)) - 1
    return i >= 0 and ord(c) <= ENDS[i]


def text_ok(s):
    """Well-formed, every code point assigned in Unicode 15.1, NFC (spec §6.1)."""
    try:
        s.encode("utf-8")
    except UnicodeEncodeError:
        return False
    if not all(assigned(c) for c in s):
        return False
    return unicodedata.normalize("NFC", s) == s


def es_string(s):
    need(text_ok(s), "string not well-formed, assigned NFC text")
    out = []
    for ch in s:
        if ch in ESCAPES:
            out.append(ESCAPES[ch])
        elif ord(ch) < 0x20:
            out.append("\\u%04x" % ord(ch))
        else:
            out.append(ch)
    return '"' + "".join(out) + '"'


def utf16_key(s):
    return s.encode("utf-16-be", "surrogatepass")


def write(value):
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, Num):
        return es_number(value.value)
    if isinstance(value, str):
        return es_string(value)
    if isinstance(value, list):
        return "[" + ",".join(write(v) for v in value) + "]"
    keys = sorted(value.keys(), key=utf16_key)
    return "{" + ",".join(es_string(k) + ":" + write(value[k]) for k in keys) + "}"


def depth_of(text):
    depth = deepest = 0
    in_string = escaped = False
    for ch in text:
        if in_string:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_string = False
        elif ch == '"':
            in_string = True
        elif ch in "[{":
            depth += 1
            deepest = max(deepest, depth)
        elif ch in "]}":
            depth -= 1
    return deepest


def no_duplicates(pairs):
    out = {}
    for key, value in pairs:
        need(key not in out, "duplicate key")
        out[key] = value
    return out


def parse_canonical(data, max_depth, where):
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        raise Bad(f"{where}: not UTF-8")
    need(depth_of(text) <= max_depth, f"{where}: too deep")
    try:
        value = json.loads(text, object_pairs_hook=no_duplicates, parse_float=Num, parse_int=Num,
                           parse_constant=lambda c: (_ for _ in ()).throw(Bad("constant")))
    except (ValueError, Bad) as error:
        raise Bad(f"{where}: not JSON ({type(error).__name__})")
    try:
        need(write(value) == text, f"{where}: not canonical")
    except Bad as error:
        raise Bad(f"{where}: {error}")
    return value


def plain(value):
    """A parsed value with numbers as Python numbers (for key and type checks)."""
    if isinstance(value, Num):
        v = value.value
        return int(v) if v.is_integer() and abs(v) <= SAFE else v
    if isinstance(value, list):
        return [plain(v) for v in value]
    if isinstance(value, dict):
        return {k: plain(v) for k, v in value.items()}
    return value


# -- meta and keys -------------------------------------------------------------------------------------------


NAME_MAX = 64
TAG = re.compile(r"[a-z0-9][a-z0-9./-]{0,63}")
WRITER = re.compile(r"[a-z0-9][a-z0-9-]{0,31}/[1-9][0-9]{0,5}")
COLUMN_TYPES = {"string", "int", "decimal", "bool", "date", "datetime", "json"}
KEY_FROM = {"string": {"string", "date"}, "hash64": {"string"}, "u64": {"int"}, "i64": {"int"}, "u32": {"int"}}


def check_name(name, where):
    need(isinstance(name, str), f"{where}: name not text")
    need(1 <= len(name.encode("utf-16-le", "surrogatepass")) // 2 <= NAME_MAX, f"{where}: name length")
    need(text_ok(name), f"{where}: name not assigned NFC text")
    need(not any(ord(c) < 0x20 or 0x7F <= ord(c) <= 0x9F for c in name), f"{where}: control character")
    return name


def exact(obj, required, optional, where):
    need(isinstance(obj, dict), f"{where}: not an object")
    for key in obj:
        need(key in required or key in optional, f"{where}: unknown field {key}")
    for key in required:
        need(key in obj, f"{where}: missing {key}")


def small_int(value, low, high, where):
    need(isinstance(value, Num) and value.value.is_integer() and low <= value.value <= high, f"{where}: integer")
    return int(value.value)


def width_of(component):
    t = component["type"]
    return 0 if t == "string" else 4 if t == "u32" else component.get("width", 8) if t == "bytes" else 8


def check_component(c, where):
    need(isinstance(c, dict), f"{where}: not an object")
    check_name(c.get("name"), where)
    t = c.get("type")
    need(isinstance(t, str), f"{where}: key type not text")
    if t == "geo":
        exact(c, {"name", "type", "scheme", "bits", "lat", "lng"}, set(), where)
        need(c["scheme"] == "geohash-bits/1", f"{where}: scheme")
        bits = small_int(c["bits"], 2, 60, where)
        need(bits % 2 == 0, f"{where}: odd bits")
        check_name(c["lat"], where)
        check_name(c["lng"], where)
        need(c["lat"] != c["lng"], f"{where}: lat and lng are the same name")
        return {"name": c["name"], "type": t, "bits": bits, "lat": c["lat"], "lng": c["lng"]}
    if t == "bytes":
        exact(c, {"name", "type", "width"}, set(), where)
        return {"name": c["name"], "type": t, "width": small_int(c["width"], 1, 64, where)}
    exact(c, {"name", "type"}, set(), where)
    need(t in KEY_FROM, f"{where}: key type")
    return {"name": c["name"], "type": t}


def check_list(value, maximum, where):
    need(isinstance(value, list) and 1 <= len(value) <= maximum, f"{where}: list size")
    return value


def check_meta(m):
    exact(m, {"format", "key", "payload", "tag", "writer"}, {"columns", "primaryKey"}, "meta")
    need(m["format"] == "fwix/2", "meta.format")
    need(m["payload"] in ("row-json/1", "row-json-group/1", "bytes"), "meta.payload")
    key = [check_component(c, f"meta.key[{i}]") for i, c in enumerate(check_list(m["key"], 8, "meta.key"))]
    need(len({c["name"] for c in key}) == len(key), "meta.key: duplicate name")
    widths = [width_of(c) for c in key]
    need(0 in widths or sum(widths) <= 64, "meta.key: too wide")
    need(isinstance(m["tag"], str) and TAG.fullmatch(m["tag"]), "meta.tag")
    need(isinstance(m["writer"], str) and WRITER.fullmatch(m["writer"]), "meta.writer")
    row = m["payload"] != "bytes"
    need(row == ("columns" in m), "meta.columns presence")
    need((m["payload"] == "row-json-group/1") == ("primaryKey" in m), "meta.primaryKey presence")
    meta = {"key": key, "payload": m["payload"], "tag": m["tag"], "width": 0 if 0 in widths else sum(widths)}
    if row:
        meta["columns"] = check_columns(m["columns"], key)
    if "primaryKey" in m:
        meta["primaryKey"] = check_primary_key(m["primaryKey"], meta["columns"])
    return meta


def check_columns(value, key):
    columns = []
    for i, c in enumerate(check_list(value, 256, "meta.columns")):
        exact(c, {"name", "type"}, set(), f"meta.columns[{i}]")
        check_name(c["name"], f"meta.columns[{i}]")
        need(isinstance(c["type"], str) and c["type"] in COLUMN_TYPES, f"meta.columns[{i}]: type")
        columns.append((c["name"], c["type"]))
    types = dict(columns)
    need(len(types) == len(columns), "meta.columns: duplicate name")
    for c in key:
        need(c["type"] != "bytes", "bytes key with a row payload")
        if c["type"] == "geo":
            need(c["name"] not in types, "geo cell name is a column")
            need(types.get(c["lat"]) == "decimal" and types.get(c["lng"]) == "decimal", "geo columns")
        else:
            need(types.get(c["name"]) in KEY_FROM[c["type"]], f"key {c['name']}: column type")
    return columns


def check_primary_key(value, columns):
    types = dict(columns)
    names = [check_name(n, "meta.primaryKey") for n in check_list(value, 8, "meta.primaryKey")]
    need(len(set(names)) == len(names), "meta.primaryKey: duplicate")
    for name in names:
        need(types.get(name) in ("string", "date", "int"), "meta.primaryKey: column")
    return names


HEX16 = re.compile(r"[0-9a-f]{16}")
DECIMAL = re.compile(r"-?[0-9]{1,40}(\.[0-9]{1,40})?")


def geo_bytes(lat_text, lng_text, bits):
    need(DECIMAL.fullmatch(lat_text) and DECIMAL.fullmatch(lng_text), "geo: coordinates not decimal")
    lat, lng = float(lat_text), float(lng_text)
    need(-90 <= lat <= 90 and -180 <= lng <= 180, "geo: out of range")
    half = bits // 2
    cells = 2.0**half
    x = min(math.floor((((-180.0 if lng == 180 else lng) + 180) / 360) * cells), int(cells) - 1)
    y = min(math.floor(((lat + 90) / 180) * cells), int(cells) - 1)
    cell = 0
    for i in range(half - 1, -1, -1):
        cell = (cell << 1) | ((x >> i) & 1)
        cell = (cell << 1) | ((y >> i) & 1)
    return (cell << (64 - bits)).to_bytes(8, "big")


def component_bytes(c, value):
    t = c["type"]
    if t == "string":
        need(isinstance(value, str) and len(value) <= 8192, "key: not text, or too long for a key")
        return unicodedata.normalize("NFC", value).encode("utf-8")
    if t == "hash64":
        need(isinstance(value, str) and HEX16.fullmatch(value), "key: hash64")
        return bytes.fromhex(value)
    need(isinstance(value, int) and not isinstance(value, bool), "key: not an integer")
    if t == "u64":
        need(0 <= value <= SAFE, "key: u64 range")
        return value.to_bytes(8, "big")
    if t == "i64":
        need(-SAFE <= value <= SAFE, "key: i64 range")
        return (value + 2**63).to_bytes(8, "big")
    need(0 <= value <= 2**32 - 1, "key: u32 range")
    return value.to_bytes(4, "big")


def encode_key(components, row):
    parts = []
    for c in components:
        if c["type"] == "geo":
            lat, lng = row.get(c["lat"]), row.get(c["lng"])
            need(isinstance(lat, str) and isinstance(lng, str), "key: geo needs coordinates")
            part = geo_bytes(lat, lng, c["bits"])
        else:
            value = row.get(c["name"])
            need(value is not None, "key: null key column")
            part = component_bytes(c, value)
        need(len(part) <= 1024, "key: a part longer than 1024 bytes")
        if len(components) > 1 and c["type"] == "string":
            part = part.replace(b"\x00", b"\x00\xff") + b"\x00\x01"
        parts.append(part)
        need(sum(len(p) for p in parts) <= 1024, "key: longer than 1024 bytes")
    key = b"".join(parts)
    need(1 <= len(key) <= 1024, "key: length")
    return key


def string_part(key, at):
    """An escaped string part of a composite key at `at`: its end after 0x00 0x01."""
    text = bytearray()
    i = at
    while i < len(key):
        if key[i] != 0:
            text.append(key[i])
            i += 1
            continue
        need(i + 1 < len(key) and key[i + 1] in (0x01, 0xFF), "key: bad escape in a string part")
        if key[i + 1] == 0x01:
            check_key_text(bytes(text))
            return i + 2
        text.append(0)
        i += 2
    raise Bad("key: a string part without its end")


def check_key_text(raw):
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        raise Bad("key: a string part is not UTF-8")
    need(text_ok(text), "key: a string part is not assigned NFC text")


def check_encoded_key(components, key):
    if len(components) == 1 and components[0]["type"] == "string":
        check_key_text(key)
        return
    at = 0
    for c in components:
        if c["type"] == "string":
            at = string_part(key, at)
            continue
        width = width_of(c)
        need(at + width <= len(key), "key: shorter than its parts")
        value = int.from_bytes(key[at : at + width], "big")
        if c["type"] == "u64":
            need(value <= SAFE, "key: u64 above 2^53-1")
        elif c["type"] == "i64":
            need(-SAFE <= value - 2**63 <= SAFE, "key: i64 out of range")
        elif c["type"] == "geo":
            need(value & ((1 << (64 - c["bits"])) - 1) == 0, "key: geo bits below the cell")
        at += width
    need(at == len(key), "key: bytes after the last part")


def read_key(cursor, h):
    key = cursor.key(h["width"], h["longest"])
    check_encoded_key(h["spec"], key)
    return key


# -- payloads ------------------------------------------------------------------------------------------------

DATE = re.compile(r"([0-9]{4})-([0-9]{2})-([0-9]{2})")
DATETIME = re.compile(
    r"([0-9]{4}-[0-9]{2}-[0-9]{2})T([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9](\.[0-9]{1,9})?)?"
    r"(Z|[+-]([01][0-9]|2[0-3]):[0-5][0-9])"
)


def is_date(text):
    m = DATE.fullmatch(text)
    if not m:
        return False
    year, month, day = (int(g) for g in m.groups())
    if not 1 <= month <= 12:
        return False
    leap = year % 4 == 0 and (year % 100 != 0 or year % 400 == 0)
    days = [31, 29 if leap else 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]
    return 1 <= day <= days


def fits(column_type, value):
    if value is None or column_type == "json":
        return True
    if column_type in ("string", "decimal", "date", "datetime"):
        if not isinstance(value, str):
            return False
        if column_type == "decimal":
            return bool(DECIMAL.fullmatch(value))
        if column_type == "date":
            return is_date(value)
        if column_type == "datetime":
            m = DATETIME.fullmatch(value)
            return bool(m) and is_date(m.group(1))
        return True
    if column_type == "int":
        return isinstance(value, int) and not isinstance(value, bool) and -SAFE <= value <= SAFE
    return isinstance(value, bool)


def check_row(meta, row, where):
    need(isinstance(row, dict), f"{where}: row not an object")
    need(set(row) == {name for name, _ in meta["columns"]}, f"{where}: columns")
    for name, column_type in meta["columns"]:
        need(fits(column_type, row[name]), f"{where}: column {name} type")
    return row


def pk_bytes(meta, row):
    types = dict(meta["columns"])
    components = [{"name": n, "type": "i64" if types[n] == "int" else "string"} for n in meta["primaryKey"]]
    return encode_key(components, row)


def check_payload(meta, key, payload, where):
    group = meta["payload"] == "row-json-group/1"
    value = plain(parse_canonical(payload, 18 if group else 17, where))
    if group:
        need(isinstance(value, list) and len(value) >= 1, f"{where}: group not a list")
        rows = value
    else:
        rows = [value]
    rows = [check_row(meta, r, where) for r in rows]
    if group:
        pks = [pk_bytes(meta, r) for r in rows]
        need(all(a < b for a, b in zip(pks, pks[1:])), f"{where}: group order")
    for r in rows:
        need(encode_key(meta["key"], r) == key, f"{where}: key does not match payload")
    return value


# -- the file ------------------------------------------------------------------------------------------------


def read_header(data):
    need(len(data) >= HEADER and data[:8] == b"FWIXFILE", "magic")
    f = struct.unpack("<8sHHHHHHIIIQQQQIIQI8sI", data[:HEADER])
    _, version, hbytes, compression, width, levels, flags = f[:7]
    block, meta_bytes, root, leaf, data_bytes, records, blocks, leaves, longest, size, meta_crc, reserved, crc = f[7:]
    need(version == 2 and hbytes == 96 and compression == 1 and flags == 0, "fixed fields")
    need(reserved == bytes(8), "reserved")
    need(crc == zlib.crc32(data[:92]), "header CRC")
    for value in (leaf, data_bytes, records, blocks, size):
        need(value <= SAFE, "8-byte field above 2^53-1")
    h = dict(width=width, levels=levels, block=block, meta=meta_bytes, root=root, leaf=leaf, data=data_bytes,
             records=records, blocks=blocks, leaves=leaves, longest=longest, size=size, meta_crc=meta_crc)
    check_arithmetic(h)
    return h


def check_arithmetic(h):
    need(h["levels"] in (1, 2), "levels")
    need(h["width"] <= 64, "key width")
    need(4096 <= h["block"] <= MAX_BLOCK and h["block"] & (h["block"] - 1) == 0, "block size")
    need(2 <= h["meta"] <= 8192 and h["root"] >= 20 and 96 + h["meta"] + h["root"] <= WINDOW, "window")
    need(h["longest"] <= 1024, "longest key")
    need(h["width"] == 0 or h["longest"] in (0, h["width"]), "longest key and width")
    need(96 + h["meta"] + h["root"] + h["leaf"] + h["data"] == h["size"], "file size")
    need(20 * h["blocks"] <= h["data"] <= h["blocks"] * gzip_bound(MAX_BLOCK), "data bytes")
    need(h["blocks"] <= h["records"] <= h["blocks"] * (MAX_BLOCK // 2), "record count")
    need(20 * h["leaves"] <= h["leaf"] <= h["leaves"] * gzip_bound(h["block"]), "leaf bytes")
    need(h["leaves"] <= h["blocks"], "leaf count")
    if h["levels"] == 1:
        need(h["leaf"] == 0 and h["leaves"] == 0, "one level has no leaves")
    else:
        need(h["leaves"] >= 1, "two levels have leaves")
    if h["records"] == 0:
        need(h["blocks"] == 0 and h["data"] == 0 and h["longest"] == 0 and h["levels"] == 1, "empty file")
    else:
        need(h["blocks"] > 0 and h["data"] > 0 and h["longest"] > 0, "file with records")


class Order:
    def __init__(self, low, high, where):
        self.low, self.high, self.prev, self.where = low, high, None, where

    def next(self, key):
        if self.prev is None and self.low is not None:
            need(key == self.low, f"{self.where}: first key differs from the parent")
        need(self.prev is None or self.prev < key, f"{self.where}: keys do not rise")
        need(self.high is None or key < self.high, f"{self.where}: key outside its interval")
        self.prev = key


def parse_page(page, h, low, high, count, total, where, leaf_root=False):
    c = Cursor(page, where)
    n = c.varint()
    need(n == count, f"{where}: entry count")
    order = Order(low, high, where)
    entries = []
    for _ in range(n):
        key = read_key(c, h)
        order.next(key)
        size = c.varint()
        if leaf_root:
            need(20 <= size <= gzip_bound(h["block"]), f"{where}: leaf size")
            blocks, nbytes = c.varint(), c.varint()
            need(blocks >= 1 and 20 * blocks <= nbytes <= blocks * gzip_bound(MAX_BLOCK), f"{where}: leaf totals")
            entries.append((key, size, blocks, nbytes))
        else:
            need(20 <= size <= gzip_bound(MAX_BLOCK), f"{where}: block size")
            entries.append((key, size))
    need(c.done(), f"{where}: bytes left over")
    if not leaf_root:
        need(sum(e[1] for e in entries) == total, f"{where}: sizes do not sum")
    return entries


def intervals(keys, high):
    return [(k, keys[i + 1] if i + 1 < len(keys) else high) for i, k in enumerate(keys)]


class Decoder:
    def __init__(self, data):
        self.data = data
        self.h = read_header(data)
        need(self.h["size"] == len(data), "file size differs from the real size")
        start = HEADER + self.h["meta"]
        meta_bytes = data[HEADER:start]
        need(zlib.crc32(meta_bytes) == self.h["meta_crc"], "meta CRC")
        self.meta = check_meta(parse_canonical(meta_bytes, 4, "meta"))
        need(self.meta["width"] == self.h["width"], "key width differs from the meta")
        self.h["spec"] = self.meta["key"]
        self.root = gunzip(data[start : start + self.h["root"]], MAX_ROOT, "root")
        self.leaf_start = start + self.h["root"]
        self.data_start = self.leaf_start + self.h["leaf"]
        self.count = 0
        self.longest = 0
        self.digest = hashlib.sha256()

    def run(self):
        h = self.h
        if h["levels"] == 1:
            entries = parse_page(self.root, h, None, None, h["blocks"], h["data"], "root")
            self.blocks(entries, self.data_start, None, "root")
        else:
            self.two_levels()
        need(self.count == h["records"], "record count")
        need(self.longest == h["longest"], "longest key")

    def two_levels(self):
        h = self.h
        leaves = parse_page(self.root, h, None, None, h["leaves"], None, "root", leaf_root=True)
        need(sum(e[1] for e in leaves) == h["leaf"], "leaf sizes")
        need(sum(e[2] for e in leaves) == h["blocks"], "leaf block counts")
        need(sum(e[3] for e in leaves) == h["data"], "leaf block bytes")
        leaf_offset, data_offset = self.leaf_start, self.data_start
        for i, (low, high) in enumerate(intervals([e[0] for e in leaves], None)):
            _, size, blocks, nbytes = leaves[i]
            page = gunzip(self.data[leaf_offset : leaf_offset + size], h["block"], f"leaf {i}")
            entries = parse_page(page, h, low, high, blocks, nbytes, f"leaf {i}")
            self.blocks(entries, data_offset, high, f"leaf {i}", low)
            leaf_offset += size
            data_offset += nbytes

    def blocks(self, entries, offset, high, where, low=None):
        keys = [e[0] for e in entries]
        if low is not None:
            need(keys[0] == low, f"{where}: first key differs from the root")
        for i, (first, end) in enumerate(intervals(keys, high)):
            size = entries[i][1]
            block = gunzip(self.data[offset : offset + size], MAX_BLOCK, f"{where} block {i}")
            self.block(block, first, end, f"{where} block {i}")
            offset += size

    def block(self, block, low, high, where):
        c = Cursor(block, where)
        order = Order(low, high, where)
        count = 0
        while not c.done():
            start = c.pos
            key = read_key(c, self.h)
            payload = c.take(c.varint())
            need(c.pos - start <= MAX_BLOCK, f"{where}: record over 1 MiB")
            order.next(key)
            if self.meta["payload"] != "bytes":
                check_payload(self.meta, key, payload, where)
            self.digest.update(struct.pack(">I", len(key)) + key + struct.pack(">I", len(payload)) + payload)
            self.longest = max(self.longest, len(key))
            self.count += 1
            count += 1
        need(count > 0, f"{where}: empty block")


def main(argv):
    with open(argv[1], "rb") as f:
        size = os.fstat(f.fileno()).st_size
        if size > MAX_INPUT:
            print("refused: larger than 64 MiB (this decoder is for the golden vectors)", file=sys.stderr)
            return 1
        data = f.read(size)
    try:
        decoder = Decoder(data)
        decoder.run()
    except Bad as error:
        print(f"refused: {error}", file=sys.stderr)
        return 1
    out = {"records": decoder.count, "levels": decoder.h["levels"], "recordsDigest": decoder.digest.hexdigest()}
    print(json.dumps(out))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
