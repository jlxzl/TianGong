/**
 * 轻量只读 Protobuf 线格式解码器（适配 Antigravity 本地 SQLite 存储）
 */

export function decodeFields(bytes) {
  const data = Buffer.from(bytes || []);
  const result = new Map();
  let offset = 0;

  const readVarint = () => {
    let value = 0n;
    for (let shift = 0n; shift < 70n && offset < data.length; shift += 7n) {
      const byte = data[offset++];
      value |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return value;
    }
    throw new Error('Invalid protobuf varint');
  };

  while (offset < data.length) {
    const key = Number(readVarint());
    const number = key >>> 3;
    const wire = key & 7;
    if (!number) throw new Error('Invalid protobuf field');

    let value;
    if (wire === 0) {
      value = Number(BigInt.asIntN(64, readVarint()));
    } else if (wire === 1 || wire === 2 || wire === 5) {
      const length = wire === 2 ? Number(readVarint()) : (wire === 1 ? 8 : 4);
      if (length < 0 || offset + length > data.length) {
        throw new Error('Truncated protobuf payload');
      }
      value = data.subarray(offset, offset + length);
      offset += length;
    } else {
      throw new Error(`Unsupported protobuf wire type: ${wire}`);
    }

    if (!result.has(number)) result.set(number, []);
    result.get(number).push(value);
  }

  return result;
}

export function firstField(map, number, fallback = null) {
  return map.get(number)?.[0] ?? fallback;
}

export function nestedFields(map, number) {
  const raw = firstField(map, number);
  if (!raw || typeof raw === 'number') return new Map();
  return decodeFields(raw);
}

export function stringField(map, number) {
  const raw = firstField(map, number);
  if (!raw || typeof raw === 'number') return '';
  return Buffer.from(raw).toString('utf8');
}

export function timestampMs(bytes) {
  if (!bytes || typeof bytes === 'number') return null;
  const map = decodeFields(bytes);
  const seconds = firstField(map, 1, 0);
  const nanos = firstField(map, 2, 0);
  if (!seconds && !nanos) return null;
  return seconds * 1000 + nanos / 1e6;
}
