export type ProtoValue = number | Uint8Array;
export type ProtoFieldMap = Map<number, ProtoValue[]>;

function toUint8Array(input: Uint8Array | ArrayBuffer | Buffer | null | undefined): Uint8Array | null {
  if (!input) return null;
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  return null;
}

function readVarint(bytes: Uint8Array, offset: number): { value: number; next: number } | null {
  let value = 0;
  let factor = 1;
  let pos = offset;
  while (pos < bytes.length && pos - offset < 10) {
    const byte = bytes[pos++];
    value += (byte & 0x7f) * factor;
    if ((byte & 0x80) === 0) {
      return { value, next: pos };
    }
    factor *= 128;
  }
  return null;
}

export function fields(input: Uint8Array | ArrayBuffer | Buffer | null | undefined): ProtoFieldMap {
  const map: ProtoFieldMap = new Map();
  const bytes = toUint8Array(input);
  if (!bytes || bytes.length === 0) return map;

  let pos = 0;
  while (pos < bytes.length) {
    const tag = readVarint(bytes, pos);
    if (!tag || tag.value <= 0) break;
    pos = tag.next;

    const fieldNumber = Math.floor(tag.value / 8);
    const wireType = tag.value % 8;
    if (fieldNumber <= 0) break;

    let entry: ProtoValue;
    if (wireType === 0) {
      const val = readVarint(bytes, pos);
      if (!val) break;
      pos = val.next;
      entry = val.value;
    } else if (wireType === 1) {
      if (pos + 8 > bytes.length) break;
      entry = bytes.subarray(pos, pos + 8);
      pos += 8;
    } else if (wireType === 2) {
      const len = readVarint(bytes, pos);
      if (!len || len.value < 0 || len.next + len.value > bytes.length) break;
      pos = len.next;
      entry = bytes.subarray(pos, pos + len.value);
      pos += len.value;
    } else if (wireType === 5) {
      if (pos + 4 > bytes.length) break;
      entry = bytes.subarray(pos, pos + 4);
      pos += 4;
    } else {
      // Unsupported deprecated group / unknown wire type -> abort scan safely.
      break;
    }

    const list = map.get(fieldNumber);
    if (list) list.push(entry);
    else map.set(fieldNumber, [entry]);
  }
  return map;
}

export function first(map: ProtoFieldMap | null | undefined, fieldNumber: number): ProtoValue | undefined;
export function first(map: ProtoFieldMap | null | undefined, fieldNumber: number, fallback: number): number;
export function first(
  map: ProtoFieldMap | null | undefined,
  fieldNumber: number,
  fallback?: number,
): ProtoValue | number | undefined {
  if (!map) return fallback;
  const values = map.get(fieldNumber);
  if (!values || values.length === 0) return fallback;
  return values[0];
}

export function nested(map: ProtoFieldMap | null | undefined, fieldNumber: number): ProtoFieldMap {
  const val = first(map, fieldNumber);
  if (!val || typeof val === "number") return new Map();
  return fields(val);
}

export function string(map: ProtoFieldMap | null | undefined, fieldNumber: number): string {
  const val = first(map, fieldNumber);
  if (!val || typeof val === "number") return "";
  return Buffer.from(val).toString("utf8");
}

export function milliseconds(durationValue: ProtoValue | undefined): number | null {
  if (!durationValue || typeof durationValue === "number" || durationValue.length === 0) return null;
  const d = fields(durationValue);
  const rawSeconds = first(d, 1);
  const rawNanos = first(d, 2);
  const seconds = typeof rawSeconds === "number" ? rawSeconds : 0;
  const nanos = typeof rawNanos === "number" ? rawNanos : 0;
  if (!d.has(1) && !d.has(2)) return null;
  const total = seconds * 1000 + Math.round(nanos / 1_000_000);
  return Number.isFinite(total) ? total : null;
}
