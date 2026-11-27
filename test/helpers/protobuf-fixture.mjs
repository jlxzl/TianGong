/**
 * 单元测试共享辅助：构造符合 Antigravity 2.31 真实字段号的 Protobuf 夹具
 */

function encodeVarint(value) {
  let v = BigInt(value);
  const bytes = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    bytes.push(b);
  } while (v > 0n);
  return Buffer.from(bytes);
}

function pbVarint(fieldNum, value) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(value)]);
}

function pbBytes(fieldNum, buf) {
  const payload = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8');
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(payload.length), payload]);
}

export function buildGenMetadataBlob({
  modelName,
  inputTokens = 0,
  outputTokens = 0,
  cacheReadTokens = 0,
  stepIndex = 1
}) {
  const usage = Buffer.concat([
    pbVarint(2, inputTokens),
    pbVarint(3, outputTokens),
    pbVarint(5, cacheReadTokens)
  ]);
  const chat = Buffer.concat([
    pbBytes(4, usage),
    pbBytes(21, modelName)
  ]);
  return Buffer.concat([
    pbBytes(1, chat),
    pbVarint(2, stepIndex)
  ]);
}

export function buildStepMetadataBlob(createdMs) {
  const sec = Math.floor(createdMs / 1000);
  const nanos = Math.floor((createdMs % 1000) * 1e6);
  const ts = Buffer.concat([pbVarint(1, sec), pbVarint(2, nanos)]);
  return pbBytes(1, ts);
}
