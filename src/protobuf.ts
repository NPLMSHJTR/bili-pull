/**
 * A minimal protobuf reader, sized to one message.
 *
 * Bilibili's full danmaku archive lives behind a protobuf endpoint
 * (`/x/v2/dm/web/seg.so`), and the obvious way to read it is to generate code from
 * the 15 KB `dm.proto` and pull in a protobuf runtime. That is a large dependency
 * for a message the client only needs six fields of.
 *
 * A protobuf message is a sequence of `(field number, wire type, value)` triples.
 * Four of the six wire types do not appear here at all, and the two that do —
 * varint and length-delimited — are about thirty lines each. So this module decodes
 * exactly what is needed and throws on anything it does not recognise, rather than
 * silently skipping bytes it failed to understand.
 */

export interface ProtoField {
  readonly field: number;
  readonly wire: number;
  readonly varint: number;
  readonly bytes: Uint8Array | undefined;
}

const WIRE_VARINT = 0;
const WIRE_64BIT = 1;
const WIRE_LENGTH = 2;
const WIRE_32BIT = 5;

export function readVarint(buffer: Uint8Array, start: number): { value: number; offset: number } {
  let value = 0;
  let shift = 0;
  let offset = start;
  for (;;) {
    const byte = buffer[offset];
    if (byte === undefined) throw new Error("truncated varint");
    offset += 1;
    // Multiplication rather than `|`: bitwise OR would truncate at 32 bits and
    // protobuf encodes 64-bit ids here.
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return { value, offset };
    shift += 7;
    if (shift > 63) throw new Error("varint longer than 64 bits");
  }
}

export function* readFields(buffer: Uint8Array): Generator<ProtoField> {
  let offset = 0;
  while (offset < buffer.length) {
    const header = readVarint(buffer, offset);
    offset = header.offset;
    const field = Math.floor(header.value / 8);
    const wire = header.value % 8;

    if (wire === WIRE_VARINT) {
      const decoded = readVarint(buffer, offset);
      offset = decoded.offset;
      yield { field, wire, varint: decoded.value, bytes: undefined };
    } else if (wire === WIRE_LENGTH) {
      const length = readVarint(buffer, offset);
      offset = length.offset;
      const end = offset + length.value;
      if (end > buffer.length) throw new Error("length-delimited field runs past the buffer");
      yield { field, wire, varint: length.value, bytes: buffer.subarray(offset, end) };
      offset = end;
    } else if (wire === WIRE_64BIT) {
      offset += 8;
      yield { field, wire, varint: 0, bytes: undefined };
    } else if (wire === WIRE_32BIT) {
      offset += 4;
      yield { field, wire, varint: 0, bytes: undefined };
    } else {
      throw new Error(`unsupported wire type ${String(wire)} for field ${String(field)}`);
    }
    if (offset > buffer.length) throw new Error("field runs past the buffer");
  }
}
