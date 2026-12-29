// This generator intentionally supports only the schema vocabulary in contracts/.
// Extend it together with the contract and wire tests when adding a new keyword.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import process from "node:process";
import { URL } from "node:url";
import { parse } from "yaml";

const root = new URL("../../../", import.meta.url);
const read = (name) => readFileSync(new URL("contracts/" + name, root), "utf8");
const json = (name) => JSON.parse(read(name + ".schema.json"));
const blocks = json("blocks");
const sockets = [json("ws-client"), json("ws-agent")];
const api = parse(read("openapi.yaml"));
const schemas = new Map();
const quote = JSON.stringify;
const upperFirst = (s) => s[0].toUpperCase() + s.slice(1);

function refName({ $ref }) {
  const name = $ref === "./blocks.schema.json" ? blocks.title : $ref.split("/").at(-1);
  if (!schemas.has(name)) throw new Error("Unknown schema " + $ref);
  return name;
}

function add(name, schema) {
  if (schema.$ref && name === refName(schema)) return;
  if (schemas.has(name)) throw new Error("Duplicate definition " + name);
  schemas.set(name, schema);
}

for (const doc of [blocks, json("entities"), ...sockets]) {
  for (const [name, schema] of Object.entries(doc.$defs)) add(name, schema);
  if (doc === blocks) {
    const array = { ...blocks };
    for (const key of ["$defs", "$schema", "$id", "title"]) delete array[key];
    add(blocks.title, array);
  }
}
for (const [name, schema] of Object.entries(api.components.schemas)) add(name, schema);

// Keep path, query and body separate, even when different routes share a DTO.
const operations = [];
for (const [path, item] of Object.entries(api.paths)) {
  for (const [method, op] of Object.entries(item)) {
    const fields = [];
    for (const location of ["path", "query"]) {
      const params = (op.parameters ?? []).filter((p) => p.in === location);
      if (!params.length) continue;
      const name = upperFirst(op.operationId) + (location === "path" ? "Params" : "Query");
      add(name, {
        type: "object", additionalProperties: false,
        properties: Object.fromEntries(params.map((p) => [p.name, p.schema])),
        required: params.filter((p) => p.required).map((p) => p.name),
      });
      fields.push(`${location}: ${name}Schema`);
    }
    const jsonSchema = (content) => refName(content["application/json"].schema) + "Schema";
    if (op.requestBody) {
      const { content } = op.requestBody;
      fields.push(content["multipart/form-data"]
        ? 'contentType: "multipart/form-data"' : `body: ${jsonSchema(content)}`);
    }
    const status = Object.keys(op.responses).find((key) => key.startsWith("2"));
    const { content } = op.responses[status];
    fields.push(content["application/octet-stream"] ? "binary: true" : `response: ${jsonSchema(content)}`);
    operations.push(`  ${op.operationId}: {
    method: "${method.toUpperCase()}", url: "${path}", status: ${status},
    ${fields.join(",\n    ")},
  },`);
  }
}

function properties(schema) {
  return Object.entries(schema.properties).map(([key, field]) => ({
    key, field, optional: !schema.required?.includes(key),
  }));
}

function union(schema) {
  const variants = schema.oneOf.map(refName);
  const first = schemas.get(variants[0]);
  const key = Object.keys(first.properties).find((k) => "const" in first.properties[k]);
  const tags = variants.map((name) => schemas.get(name).properties[key].const);
  if (!key || tags.includes(undefined) || new Set(tags).size !== variants.length) {
    throw new Error("Missing or ambiguous discriminator " + variants);
  }
  return { variants, key, tags };
}

const keywords = new Set([
  "type", "description", "$ref", "enum", "const", "oneOf", "anyOf", "format", "pattern", "minLength",
  "items", "minItems", "properties", "minProperties", "additionalProperties", "required",
  "minimum", "maximum", "if", "then", "else",
]);

function nullableRef({ anyOf }) {
  if (anyOf.length !== 2 || !anyOf[0].$ref || anyOf[1].type !== "null") {
    throw new Error("Expected a reference followed by null in anyOf");
  }
  return refName(anyOf[0]);
}

// Conditional clauses constrain a subset of fields on a strict parent DTO.
// Build the predicate schemas once, outside the per-message parse path.
function conditional(s) {
  const clauses = [s.if, s.then, ...(s.else ? [s.else] : [])].map((clause) => {
    if (!clause?.properties || Object.keys(clause).length !== 1) {
      throw new Error("Expected a properties-only conditional");
    }
    const rules = Object.entries(clause.properties).map(([key, field]) => {
      if (!s.required?.includes(key)) throw new Error("Conditional needs required key " + key);
      return `${key}: ${zod(field)}`;
    });
    return `z.object({ ${rules.join(", ")} })`;
  });
  return `.refine(whenFields(\n  ${clauses.join(",\n  ")},\n))`;
}

function zod(s) {
  for (const key of Object.keys(s)) {
    if (!keywords.has(key)) throw new Error("Unsupported schema keyword " + key);
  }
  if (s.$ref) return refName(s) + "Schema";
  if (s.anyOf) return nullableRef(s) + "Schema.nullable()";
  if (s.oneOf) {
    const { variants, key } = union(s);
    return `z.discriminatedUnion("${key}", [\n${variants.map((v) => "  " + v + "Schema,").join("\n")}\n])`;
  }
  if (s.enum) return `z.enum(${quote(s.enum)})`;
  if ("const" in s) return `z.literal(${quote(s.const)})`;
  if (Array.isArray(s.type) && s.type[1] === "null") return zod({ ...s, type: s.type[0] }) + ".nullable()";
  if (s.type === "object") {
    if (s.additionalProperties === true) return "z.record(z.string(), z.json())";
    if (s.additionalProperties !== false) throw new Error("Expect explicit additionalProperties");
    const fields = properties(s).map(({ key, field, optional }) =>
      `  ${key}: ${zod(field)}${optional ? ".optional()" : ""},`);
    const refinement = s.minProperties
      ? `.refine((obj) => Object.values(obj).filter((v) => v !== undefined).length >= ${s.minProperties})` : "";
    return `z.strictObject({${fields.length ? "\n" + fields.join("\n") + "\n" : ""}})${refinement}` +
      (s.if ? conditional(s) : "");
  }
  if (s.type === "array") return `z.array(${zod(s.items)})` + (s.minItems ? `.min(${s.minItems})` : "");
  if (s.type === "integer") return `z.int().min(${s.minimum}).max(${s.maximum})`;
  if (s.type === "boolean") return "z.boolean()";
  if (s.type === "null") return "z.null()";
  if (s.type === "string") {
    const formats = { uuid: "z.guid()", email: "z.email()", "date-time": "timestamp" };
    if (s.format && !formats[s.format]) throw new Error("Unsupported format " + s.format);
    let rule = formats[s.format] ?? "z.string()";
    if (s.pattern) rule += `.regex(new RegExp(${quote(s.pattern)}))`;
    if (s.minLength) rule += `.min(${s.minLength})`;
    return rule;
  }
  throw new Error("Unsupported schema " + quote(s));
}

const notice = "// Code generated from contracts/ by pnpm --filter @hjm/protocol generate. DO NOT EDIT.";
const ts = [notice + '\nimport { z } from "zod";',
  'const timestamp = z.iso.datetime({ offset: true }).regex(/T\\d{2}:\\d{2}:\\d{2}/);'];
ts.push(`function whenFields(condition: z.ZodType, yes: z.ZodType, no?: z.ZodType) {
  return (value: unknown) => {
    const rule = condition.safeParse(value).success ? yes : no;
    return !rule || rule.safeParse(value).success;
  };
}`);
function exportSchema(name, expr) {
  ts.push(`export const ${name}Schema = ${expr};\nexport type ${name} = z.infer<typeof ${name}Schema>;`);
}
for (const [name, schema] of schemas) exportSchema(name, zod(schema));
ts.push(`export const restOperations = {\n${operations.join("\n")}\n} as const;`);
ts.push(`function frame<T extends string, P extends z.ZodType>(type: T, payload: P) {
  return z.strictObject({
    type: z.literal(type),
    req_id: ${zod(sockets[0].properties.req_id)}.optional(),
    ts: ${zod(sockets[0].properties.ts)},
    payload,
  });
}`);
for (const socket of sockets) {
  const groups = [];
  for (const direction of socket.oneOf) {
    const name = direction.title + "Frame";
    const frames = direction.oneOf.map(({ properties: { type, payload } }) =>
      `  frame("${type.const}", ${zod(payload)}),`);
    exportSchema(name, `z.discriminatedUnion("type", [\n${frames.join("\n")}\n])`);
    groups.push(`  ...${name}Schema.options,`);
  }
  exportSchema(socket.title, `z.discriminatedUnion("type", [\n${groups.join("\n")}\n])`);
}

const go = [notice + `
package protocol

import (
  "encoding/json"
  "fmt"
  "time"

  "github.com/google/uuid"
)`];

function goName(key) {
  return key.replace(/Id$/, "ID").split(/[_.]/).map((s) =>
    ["id", "url", "ip", "db", "dm", "ws", "mcp", "mime"].includes(s) ? s.toUpperCase() : upperFirst(s)
  ).join("").replace(/Ids$/, "IDs");
}

function goType(s) {
  if (s.$ref) return refName(s);
  if (s.anyOf) return "*" + nullableRef(s);
  if (Array.isArray(s.type)) return "*" + goType({ ...s, type: s.type[0] });
  if (s.type === "array") return "[]" + goType(s.items);
  if (s.format === "uuid") return "uuid.UUID";
  if (s.format === "date-time") return "time.Time";
  return { string: "string", integer: "int64", boolean: "bool", object: "map[string]any" }[s.type];
}

// The wrapper selects a concrete Go struct using the same discriminator as Zod.
// Encoding a freshly constructed variant fills in its wire tag automatically.
function goUnion(name, schema) {
  const { variants, key, tags } = union(schema);
  const method = "marshal" + name;
  const cases = variants.map((v, i) => `case "${tags[i]}": target = new(${v})`);
  go.push(`type ${name} struct { Value ${name}Value }
type ${name}Value interface { ${method}() ([]byte, error) }

func (v ${name}) MarshalJSON() ([]byte, error) {
  if v.Value == nil { return nil, fmt.Errorf("missing ${name} value") }
  return v.Value.${method}()
}

func (v *${name}) UnmarshalJSON(data []byte) error {
  var tag struct { ${goName(key)} string }
  if err := json.Unmarshal(data, &tag); err != nil { return fmt.Errorf("decode ${name} tag: %w", err) }
  var target ${name}Value
  switch tag.${goName(key)} {
  ${cases.join("\n")}
  default: return fmt.Errorf("unknown ${name} ${key}: %q", tag.${goName(key)})
  }
  if err := decodeStrict(data, target); err != nil { return fmt.Errorf("decode ${name}: %w", err) }
  v.Value = target
  return nil
}`);
  variants.forEach((v, i) => go.push(`func (v ${v}) ${method}() ([]byte, error) {
    v.${goName(key)} = "${tags[i]}"
    return json.Marshal(v)
  }`));
}

for (const [name, schema] of schemas) {
  if (schema.oneOf) {
    goUnion(name, schema);
  } else if (schema.enum) {
    const values = schema.enum.map((v) => `${name}${goName(v)} ${name} = "${v}"`);
    go.push(`type ${name} string\nconst (\n${values.join("\n")}\n)`);
  } else if (schema.properties) {
    const fields = properties(schema).map(({ key, field, optional }) => {
      let type = goType(field);
      if (optional && !type.startsWith("*") && !type.startsWith("[]") && !type.startsWith("map[")) type = "*" + type;
      const tag = key + (optional ? ",omitzero" : "");
      // Agent history uses a strict pgx scan of the v0.1 Message columns.
      // Keep optional enrichments on the wire without requiring them in that projection.
      const dbTag = name === "Message" && optional ? ' db:"-"' : "";
      return `${goName(key)} ${type} \`json:"${tag}"${dbTag}\``;
    });
    go.push(`type ${name} struct {\n${fields.join("\n")}\n}`);
  } else {
    go.push(`type ${name} ${goType(schema)}`);
  }
}

for (const socket of sockets) {
  const prefix = socket.title.replace("WsFrame", "");
  const constants = [];
  for (const { title, oneOf } of socket.oneOf) {
    const cases = oneOf.map(({ properties: { type, payload } }) => {
      const name = prefix + goName(type.const.replace(/^agent\./, ""));
      constants.push(`${name} = "${type.const}"`);
      return `case ${name}: target = new(${refName(payload)})`;
    });
    go.push(`func (e Envelope) Decode${title}() (any, error) {
      var target any
      switch e.Type {
        ${cases.join("\n")}
        default: return nil, fmt.Errorf("unknown ${title} frame: %q", e.Type)
      }
      if err := decodeStrict(e.Payload, target); err != nil {
        return nil, fmt.Errorf("decode %s payload: %w", e.Type, err)
      }
      return target, nil
    }`);
  }
  go.push(`const (\n${constants.join("\n")}\n)`);
}

function output(file, source) {
  const url = new URL(file, root);
  if (!process.argv.includes("--check")) writeFileSync(url, source);
  else if (readFileSync(url, "utf8") !== source) {
    throw new Error(file + " is stale. Run pnpm --filter @hjm/protocol generate");
  }
}
output("packages/protocol/src/generated.ts", ts.join("\n\n") + "\n");
output("apps/server/internal/protocol/contract_gen.go",
  execFileSync("gofmt", { input: go.join("\n\n"), encoding: "utf8" }));
