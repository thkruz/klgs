/**
 * A small reader of the XTCE file for the tests: enough XML for what the generator writes, and enough XTCE to take a packet apart by the
 * containers alone and to put a command together by the argument layout. It takes nothing from the dictionary or the codec.
 */

export interface Xml { tag: string; attrs: Record<string, string>; kids: Xml[]; text: string }

const unescape = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');

export function parseXml(source: string): Xml {
  const top: Xml = { tag: '', attrs: {}, kids: [], text: '' };
  const stack = [top];
  for (const [, close, tag, attrs, empty, text] of source.matchAll(/<\?[^>]*\?>|<(\/)?([\w:-]+)((?:\s+[\w:-]+="[^"]*")*)\s*(\/)?>|([^<]+)/g)) {
    const here = stack[stack.length - 1];
    if (text !== undefined) { if (text.trim()) here.text += unescape(text); continue; }
    if (tag === undefined) continue;
    if (close) { if (stack.pop()!.tag !== tag) throw new Error(`unbalanced </${tag}>`); continue; }
    const node: Xml = { tag, attrs: {}, kids: [], text: '' };
    for (const [, name, value] of attrs.matchAll(/([\w:-]+)="([^"]*)"/g)) node.attrs[name] = unescape(value);
    here.kids.push(node);
    if (!empty) stack.push(node);
  }
  if (stack.length !== 1) throw new Error('unclosed element');
  return top.kids[0];
}

export const child = (n: Xml, tag: string): Xml | undefined => n.kids.find((k) => k.tag === tag);
const need = (n: Xml, tag: string): Xml => { const c = child(n, tag); if (!c) throw new Error(`${n.tag} has no ${tag}`); return c; };
const path = (n: Xml, ...tags: string[]) => tags.reduce(need, n);
const byName = (nodes: Xml[]) => {
  const m = new Map<string, Xml>();
  for (const n of nodes) { if (m.has(n.attrs.name)) throw new Error(`${n.attrs.name} is there twice`); m.set(n.attrs.name, n); }
  return m;
};
const get = (m: Map<string, Xml>, name: string): Xml => { const n = m.get(name); if (!n) throw new Error(`no ${name}`); return n; };

class Bits {
  at = 0;
  constructor(readonly data: Uint8Array) {}
  read(n: number): bigint {
    if (this.at + n > this.data.length * 8) throw new Error('past the end of the packet');
    let v = 0n;
    for (let i = 0; i < n; i++, this.at++) v = (v << 1n) | BigInt((this.data[this.at >> 3] >> (7 - (this.at % 8))) & 1);
    return v;
  }
}

const float32 = (raw: bigint) => { const d = new DataView(new ArrayBuffer(4)); d.setUint32(0, Number(raw)); return d.getFloat32(0); };

/** Throws on anything this reader would read wrongly: other encodings, a signed type and encoding that differ, other range forms. */
function supported(n: Xml) {
  const { encoding, rangeForm, signed } = n.attrs;
  if (n.tag === 'IntegerDataEncoding' && !['unsigned', 'twosComplement'].includes(encoding ?? 'unsigned')) throw new Error(`integer encoding ${encoding}`);
  if (n.tag === 'FloatDataEncoding' && ((encoding ?? 'IEEE754_1985') !== 'IEEE754_1985' || n.attrs.sizeInBits !== '32')) {
    throw new Error(`float encoding ${encoding} of ${n.attrs.sizeInBits} bits`);
  }
  if (rangeForm !== undefined && rangeForm !== 'outside') throw new Error(`range form ${rangeForm}`);
  if (n.tag === 'IntegerParameterType' || n.tag === 'IntegerArgumentType') {
    const twos = need(n, 'IntegerDataEncoding').attrs.encoding === 'twosComplement';
    if (twos !== (signed !== 'false')) throw new Error(`${n.attrs.name}: signed ${signed ?? 'true'} with another encoding`);
  }
  n.kids.forEach(supported);
}

/** The integer encoding of a type, and for a time the line from the sent number to seconds since 1970. */
function integerOf(type: Xml) {
  const time = type.tag.startsWith('AbsoluteTime');
  const holder = time ? need(type, 'Encoding') : type;
  if (time) {
    const { units } = holder.attrs;
    const epoch = path(type, 'ReferenceTime', 'Epoch').text;
    if ((units ?? 'seconds') !== 'seconds' || epoch !== 'UNIX') throw new Error(`time in ${units} from ${epoch}`);
  }
  const { encoding, sizeInBits } = need(holder, 'IntegerDataEncoding').attrs;
  return {
    size: Number(sizeInBits ?? 8), twos: encoding === 'twosComplement',
    scale: time ? Number(holder.attrs.scale ?? 1) : 1, offset: time ? Number(holder.attrs.offset ?? 0) : 0,
  };
}

function compare(left: number, operator: string, right: number): boolean {
  if (operator === '==') return left === right;
  if (operator === '>=') return left >= right;
  throw new Error(`operator ${operator}`);
}

export interface Decoded {
  /** The concrete container that the restrictions picked. */
  container: string;
  /** Every parameter in the order of the packet: numbers as sent, binary as hex. */
  values: { name: string; alias?: string; value: number | string }[];
}

export function xtceReader(source: string) {
  const root = parseXml(source);
  supported(root);
  const tm = need(root, 'TelemetryMetaData');
  const types = byName(need(tm, 'ParameterTypeSet').kids);
  const parameters = byName(need(tm, 'ParameterSet').kids);
  const containers = byName(need(tm, 'ContainerSet').kids);
  const cmd = need(root, 'CommandMetaData');
  const argumentTypes = byName(need(cmd, 'ArgumentTypeSet').kids);
  const metas = byName(need(cmd, 'MetaCommandSet').kids);

  function holds(condition: Xml, seen: Map<string, number>): boolean {
    const value = (ref: string) => { const v = seen.get(ref); if (v === undefined) throw new Error(`${ref} is not read yet`); return v; };
    const c = condition.kids[0];
    if (c.tag === 'Comparison') return compare(value(c.attrs.parameterRef), c.attrs.comparisonOperator, Number(c.attrs.value));
    if (c.tag === 'ComparisonList') return c.kids.every((k) => compare(value(k.attrs.parameterRef), k.attrs.comparisonOperator, Number(k.attrs.value)));
    if (c.tag === 'BooleanExpression') {
      return need(c, 'ORedConditions').kids.some((k) => compare(value(need(k, 'ParameterInstanceRef').attrs.parameterRef), need(k, 'ComparisonOperator').text, Number(need(k, 'Value').text)));
    }
    throw new Error(`condition ${c.tag}`);
  }

  function entries(container: Xml, bits: Bits, seen: Map<string, number>, out: Decoded['values']) {
    for (const e of need(container, 'EntryList').kids) {
      const when = child(e, 'IncludeCondition');
      if (when && !holds(when, seen)) continue;
      const gap = child(e, 'LocationInContainerInBits');
      if (gap) bits.at += Number(need(gap, 'FixedValue').text);
      if (e.tag === 'ContainerRefEntry') {
        const count = seen.get(path(e, 'RepeatEntry', 'Count', 'DynamicValue', 'ParameterInstanceRef').attrs.parameterRef)!;
        for (let i = 0; i < count; i++) entries(get(containers, e.attrs.containerRef), bits, seen, out);
        continue;
      }
      const parameter = get(parameters, e.attrs.parameterRef);
      const type = get(types, parameter.attrs.parameterTypeRef);
      const alias = child(parameter, 'AliasSet')?.kids[0].attrs.alias;
      let value: number | string;
      if (type.tag === 'BinaryParameterType') {
        const size = path(type, 'BinaryDataEncoding', 'SizeInBits', 'DynamicValue');
        const adjust = need(size, 'LinearAdjustment').attrs;
        const length = seen.get(need(size, 'ParameterInstanceRef').attrs.parameterRef)! * Number(adjust.slope) + Number(adjust.intercept);
        value = '';
        for (let i = 0; i < length / 8; i++) value += bits.read(8).toString(16).padStart(2, '0');
      } else {
        if (child(type, 'FloatDataEncoding')) value = float32(bits.read(32));
        else {
          const { size, twos, scale, offset } = integerOf(type);
          const raw = bits.read(size);
          value = Number(twos ? BigInt.asIntN(size, raw) : raw) * scale + offset;
        }
        seen.set(parameter.attrs.name, value);
      }
      out.push({ name: parameter.attrs.name, alias, value });
    }
  }

  const baseOf = (c: Xml) => child(c, 'BaseContainer')?.attrs.containerRef;

  /** Reads from the root container and goes down to the one whose restriction holds, until none does. */
  function decode(packet: Uint8Array): Decoded {
    const bits = new Bits(packet);
    const seen = new Map<string, number>();
    const values: Decoded['values'] = [];
    let container = get(containers, 'CCSDS_SpacePacket');
    for (;;) {
      entries(container, bits, seen, values);
      const next = [...containers.values()].filter((c) => baseOf(c) === container.attrs.name
        && holds(path(c, 'BaseContainer', 'RestrictionCriteria'), seen));
      if (next.length > 1) throw new Error('two containers fit');
      if (!next.length) break;
      container = next[0];
    }
    if (container.attrs.abstract === 'true') throw new Error(`nothing fits below ${container.attrs.name}`);
    return { container: container.attrs.name, values };
  }

  /** The bytes of a command from the values of its arguments; a list argument is its numbers in order. Ranges are checked. */
  function encode(name: string, values: Record<string, number | number[][]>): Uint8Array {
    const meta = get(metas, name);
    const chain = [meta];
    for (let base = child(meta, 'BaseMetaCommand'); base; base = child(chain[0], 'BaseMetaCommand')) chain.unshift(get(metas, base.attrs.metaCommandRef));
    const args = byName(chain.flatMap((m) => child(m, 'ArgumentList')?.kids ?? []));
    const bytes: number[] = [];
    let at = 0;
    const assigned = new Map(chain.flatMap((m) => {
      const base = child(m, 'BaseMetaCommand');
      return (base && child(base, 'ArgumentAssignmentList'))?.kids.map((a) => [a.attrs.argumentName, Number(a.attrs.argumentValue)] as const) ?? [];
    }));
    for (const [arg, v] of assigned) {
      get(args, arg);
      if (values[arg] !== undefined && values[arg] !== v) throw new Error(`${arg} is assigned ${v}, not ${values[arg]}`);
    }
    const write = (v: bigint, size: number) => {
      for (let i = size - 1; i >= 0; i--, at++) {
        if (at % 8 === 0) bytes.push(0);
        bytes[bytes.length - 1] |= Number((v >> BigInt(i)) & 1n) << (7 - (at % 8));
      }
    };
    const scalar = (typeName: string, value: number, label: string) => {
      const type = get(argumentTypes, typeName);
      const float = child(type, 'FloatDataEncoding');
      if (float) {
        const d = new DataView(new ArrayBuffer(4));
        d.setFloat32(0, value);
        write(BigInt(d.getUint32(0)), 32);
        return;
      }
      const range = child(type, 'ValidRangeSet')?.kids[0].attrs;
      if (range && ((range.minInclusive !== undefined && value < Number(range.minInclusive)) || (range.maxInclusive !== undefined && value > Number(range.maxInclusive)))) {
        throw new Error(`${label} ${value} is out of range`);
      }
      const list = child(type, 'EnumerationList');
      if (list && !list.kids.some((k) => Number(k.attrs.value) === value)) throw new Error(`${label} ${value} is not in the list`);
      const { size, twos, scale, offset } = integerOf(type);
      const sent = BigInt(type.tag.startsWith('AbsoluteTime') ? Math.round((value - offset) / scale) : value);
      if ((twos ? BigInt.asIntN(size, sent) : BigInt.asUintN(size, sent)) !== sent) throw new Error(`${label} ${value} is out of range of its encoding`);
      write(BigInt.asUintN(size, sent), size);
    };
    for (const m of chain) {
      for (const e of path(m, 'CommandContainer', 'EntryList').kids) {
        if (e.tag === 'FixedValueEntry') { write(BigInt(`0x${e.attrs.binaryValue}`), Number(e.attrs.sizeInBits)); continue; }
        const argument = get(args, e.attrs.argumentRef);
        const value = assigned.get(argument.attrs.name) ?? values[argument.attrs.name];
        if (value === undefined) throw new Error(`no value for ${argument.attrs.name}`);
        if (e.tag === 'ArgumentRefEntry') { scalar(argument.attrs.argumentTypeRef, value as number, argument.attrs.name); continue; }
        // an array of aggregates: its length comes from another argument
        const type = get(argumentTypes, argument.attrs.argumentTypeRef);
        const end = path(type, 'DimensionList', 'Dimension', 'EndingIndex', 'DynamicValue');
        const counter = get(args, need(end, 'ArgumentInstanceRef').attrs.argumentRef);
        const count = values[counter.attrs.name] as number;
        const range = path(get(argumentTypes, counter.attrs.argumentTypeRef), 'ValidRangeSet', 'ValidRange').attrs;
        if (count < Number(range.minInclusive) || count > Number(range.maxInclusive)) throw new Error(`${counter.attrs.name} ${count} is out of range`);
        const rows = value as number[][];
        if (rows.length !== count + Number(need(end, 'LinearAdjustment').attrs.intercept) + 1) throw new Error('wrong number of rows');
        const members = path(get(argumentTypes, type.attrs.arrayTypeRef), 'MemberList').kids;
        for (const row of rows) members.forEach((member, i) => scalar(member.attrs.typeRef, row[i], member.attrs.name));
      }
    }
    return Uint8Array.from(bytes);
  }

  return { root, types, parameters, argumentTypes, containers, metas, decode, encode };
}
