import { z } from "zod";

type JsonSchema = Record<string, unknown>;

/**
 * The JSON Schema of a zod 3 schema, for a model's tool parameters. Covers
 * the shapes the protocol's answer schemas use: objects, strings, numbers,
 * booleans, arrays, enums, literals, unions, records, and the optional,
 * nullable, default and transform wrappers. A transform is described by its
 * input; the zod schema still validates and transforms the answer.
 *
 * @param schema - A zod 3 schema.
 * @returns A plain JSON Schema object.
 */
export function zodToJsonSchema(schema: z.ZodTypeAny): JsonSchema {
  const json = convert(schema);
  return schema.description ? { ...json, description: schema.description } : json;
}

/** Whether an object property may be left out: it accepts undefined, through any wrapper. */
function isOptional(schema: z.ZodTypeAny): boolean {
  return schema.isOptional();
}

/** Adds the schema's own description to what its inner shape produced. */
function described(schema: z.ZodTypeAny, json: JsonSchema): JsonSchema {
  return schema.description ? { ...json, description: schema.description } : json;
}

/** Widens a schema to allow null. */
function nullable(json: JsonSchema): JsonSchema {
  const { description, ...rest } = json;
  const type = rest.type;
  const widened = typeof type === "string" && !("enum" in rest)
    ? { ...rest, type: [type, "null"] }
    : { anyOf: [rest, { type: "null" }] };
  return description === undefined ? widened : { ...widened, description };
}

function convert(schema: z.ZodTypeAny): JsonSchema {
  const def = schema._def as Record<string, unknown> & { typeName?: string };
  switch (def.typeName) {
    case z.ZodFirstPartyTypeKind.ZodObject: {
      const shape = (schema as z.ZodObject<z.ZodRawShape>).shape;
      const properties: Record<string, JsonSchema> = {};
      const required: string[] = [];
      for (const [key, value] of Object.entries(shape)) {
        properties[key] = described(value, convert(value));
        if (!isOptional(value)) required.push(key);
      }
      return {
        type: "object",
        properties,
        ...(required.length ? { required } : {}),
        additionalProperties: false,
      };
    }
    case z.ZodFirstPartyTypeKind.ZodString: {
      const json: JsonSchema = { type: "string" };
      for (const check of (def.checks as Array<{ kind: string; value?: number }>) ?? []) {
        if (check.kind === "min") json.minLength = check.value;
        else if (check.kind === "max") json.maxLength = check.value;
        else if (check.kind === "length") { json.minLength = check.value; json.maxLength = check.value; }
      }
      return json;
    }
    case z.ZodFirstPartyTypeKind.ZodNumber: {
      const json: JsonSchema = { type: "number" };
      for (const check of (def.checks as Array<{ kind: string; value?: number; inclusive?: boolean }>) ?? []) {
        if (check.kind === "int") json.type = "integer";
        else if (check.kind === "min") json[check.inclusive ? "minimum" : "exclusiveMinimum"] = check.value;
        else if (check.kind === "max") json[check.inclusive ? "maximum" : "exclusiveMaximum"] = check.value;
      }
      return json;
    }
    case z.ZodFirstPartyTypeKind.ZodBigInt:
      return { type: "integer" };
    case z.ZodFirstPartyTypeKind.ZodBoolean:
      return { type: "boolean" };
    case z.ZodFirstPartyTypeKind.ZodDate:
      return { type: "string", format: "date-time" };
    case z.ZodFirstPartyTypeKind.ZodNull:
      return { type: "null" };
    case z.ZodFirstPartyTypeKind.ZodArray: {
      const items = def.type as z.ZodTypeAny;
      const json: JsonSchema = { type: "array", items: described(items, convert(items)) };
      const min = def.minLength as { value: number } | null;
      const max = def.maxLength as { value: number } | null;
      const exact = def.exactLength as { value: number } | null;
      if (min) json.minItems = min.value;
      if (max) json.maxItems = max.value;
      if (exact) { json.minItems = exact.value; json.maxItems = exact.value; }
      return json;
    }
    case z.ZodFirstPartyTypeKind.ZodTuple: {
      const items = (def.items as z.ZodTypeAny[]).map((item) => described(item, convert(item)));
      return { type: "array", prefixItems: items, minItems: items.length, maxItems: items.length };
    }
    case z.ZodFirstPartyTypeKind.ZodEnum:
      return { type: "string", enum: [...(def.values as string[])] };
    case z.ZodFirstPartyTypeKind.ZodNativeEnum: {
      const object = def.values as Record<string, string | number>;
      // Numeric enums map names back to numbers; keep only the real values.
      const values = Object.keys(object).filter((key) => typeof object[object[key]!] !== "number").map((key) => object[key]!);
      return { enum: values };
    }
    case z.ZodFirstPartyTypeKind.ZodLiteral: {
      const value = def.value;
      return value === null ? { type: "null" } : { type: typeof value, const: value };
    }
    case z.ZodFirstPartyTypeKind.ZodUnion:
    case z.ZodFirstPartyTypeKind.ZodDiscriminatedUnion: {
      const options = [...(def.options as Iterable<z.ZodTypeAny>)];
      return { anyOf: options.map((option) => described(option, convert(option))) };
    }
    case z.ZodFirstPartyTypeKind.ZodRecord: {
      const value = def.valueType as z.ZodTypeAny;
      return { type: "object", additionalProperties: described(value, convert(value)) };
    }
    case z.ZodFirstPartyTypeKind.ZodNullable: {
      const inner = def.innerType as z.ZodTypeAny;
      return nullable(described(inner, convert(inner)));
    }
    case z.ZodFirstPartyTypeKind.ZodOptional:
    case z.ZodFirstPartyTypeKind.ZodReadonly:
    case z.ZodFirstPartyTypeKind.ZodCatch: {
      const inner = def.innerType as z.ZodTypeAny;
      return described(inner, convert(inner));
    }
    case z.ZodFirstPartyTypeKind.ZodDefault: {
      const inner = def.innerType as z.ZodTypeAny;
      return { ...described(inner, convert(inner)), default: (def.defaultValue as () => unknown)() };
    }
    case z.ZodFirstPartyTypeKind.ZodBranded: {
      const inner = def.type as z.ZodTypeAny;
      return described(inner, convert(inner));
    }
    case z.ZodFirstPartyTypeKind.ZodEffects: {
      const inner = def.schema as z.ZodTypeAny;
      return described(inner, convert(inner));
    }
    case z.ZodFirstPartyTypeKind.ZodPipeline: {
      const inner = def.in as z.ZodTypeAny;
      return described(inner, convert(inner));
    }
    case z.ZodFirstPartyTypeKind.ZodLazy:
      return convert((def.getter as () => z.ZodTypeAny)());
    default:
      return {};
  }
}
