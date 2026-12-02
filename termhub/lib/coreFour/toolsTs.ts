'use strict';

// Tools as TypeScript declarations (after ia3-1's /tools): a tool list as the model was offered it
// ({name, description, input_schema}) rendered as `declare function` lines. Pure.
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Json = import('./harness/types.ts').Json;

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** Pure: a JSON Schema as a TypeScript type. */
function schemaToTs(s: Json, indent = ''): string {
  if (!s || typeof s !== 'object') return 'unknown';
  if (Array.isArray(s.enum)) return s.enum.map((v: unknown) => JSON.stringify(v)).join(' | ') || 'never';
  if (s.const !== undefined) return JSON.stringify(s.const);
  for (const k of ['anyOf', 'oneOf']) if (Array.isArray(s[k])) return s[k].map((x: Json) => schemaToTs(x, indent)).join(' | ');
  if (Array.isArray(s.allOf)) return s.allOf.map((x: Json) => schemaToTs(x, indent)).join(' & ');
  const type = Array.isArray(s.type) ? s.type : [s.type];
  const one = (t: string): string => {
    if (t === 'string') return 'string';
    if (t === 'integer' || t === 'number') return 'number';
    if (t === 'boolean') return 'boolean';
    if (t === 'null') return 'null';
    if (t === 'array') {
      const item = schemaToTs(s.items, indent);
      return /[|&]/.test(item) ? `Array<${item}>` : `${item}[]`;
    }
    if (t === 'object' || (t === undefined && s.properties)) return objectToTs(s, indent);
    return 'unknown';
  };
  return type.map(one).join(' | ');
}
function objectToTs(s: Json, indent: string): string {
  const props = s.properties && typeof s.properties === 'object' ? Object.entries(s.properties) : [];
  if (!props.length) return s.additionalProperties ? `Record<string, ${schemaToTs(s.additionalProperties, indent)}>` : 'Record<string, unknown>';
  const req = new Set(Array.isArray(s.required) ? s.required : []);
  const inner = indent + '  ';
  const lines = props.map(([k, v]: [string, any]) => {
    const doc = v && v.description ? `${inner}/** ${String(v.description).replace(/\*\//g, '* /').replace(/\s+/g, ' ').slice(0, 300)} */\n` : '';
    return `${doc}${inner}${IDENT.test(k) ? k : JSON.stringify(k)}${req.has(k) ? '' : '?'}: ${schemaToTs(v, inner)};`;
  });
  return `{\n${lines.join('\n')}\n${indent}}`;
}
/** Pure: the tool list a request offered, as `declare function` lines with their descriptions. */
function toolsToTs(tools: Json[]): string {
  return tools.map((t) => {
    const name = String(t.name || t.type || 'tool');
    if (!t.input_schema) return `/** server tool: ${JSON.stringify(t.type || 'unknown')} */\ndeclare const ${IDENT.test(name) ? name : '_tool'}: unknown;`;
    const desc = String(t.description || '').trim();
    const doc = desc ? `/**\n${desc.split('\n').map((l) => ` * ${l.replace(/\*\//g, '* /')}`).join('\n')}\n */\n` : '';
    return `${doc}declare function ${IDENT.test(name) ? name : JSON.stringify(name)}(params: ${schemaToTs(t.input_schema)}): Promise<ToolResult>;`;
  }).join('\n\n');
}

module.exports = { schemaToTs, toolsToTs };
