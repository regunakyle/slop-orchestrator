/**
 * Builds `src/webhook-schema.json` from GitHub's official OpenAPI webhooks spec.
 *
 * The generated file keeps only the fields the service reads, with the types,
 * enums, and required flags copied from the spec. `src/validation.ts` compiles
 * it at startup with Ajv and `evaluateWebhook` rejects payloads that do not
 * match with `400 invalid_payload`.
 *
 * Run: bun run schema:generate
 */
import specData from "@octokit/openapi-webhooks/generated/api.github.com.json" with { type: "json" };

type JsonSchema = {
  $ref?: string;
  allOf?: JsonSchema[];
  type?: string | string[];
  enum?: unknown[];
  const?: unknown;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  [key: string]: unknown;
};

/** `true` keeps a value node as-is (type, enum); an object picks nested keys. */
export type PickTree = { [key: string]: true | PickTree };

const COMMON: PickTree = {
  action: true,
  installation: { id: true },
  repository: { full_name: true },
  sender: { login: true, type: true },
};

/** Fields `src/policy.ts` reads, per accepted event and action. */
export const PICK_TREES: Record<string, PickTree> = {
  "issue-comment-created": {
    ...COMMON,
    issue: { number: true, title: true, user: { login: true }, pull_request: true },
    comment: { id: true, body: true, user: { login: true }, html_url: true },
  },
  "pull-request-review-comment-created": {
    ...COMMON,
    pull_request: { number: true, title: true, user: { login: true } },
    comment: { id: true, body: true, user: { login: true }, html_url: true },
  },
  "pull-request-review-submitted": {
    ...COMMON,
    pull_request: { number: true, title: true, user: { login: true } },
    review: { id: true, body: true, user: { login: true }, html_url: true },
  },
  "issues-opened": {
    ...COMMON,
    issue: { number: true, title: true, body: true, user: { login: true } },
  },
};

const spec = specData as unknown as {
  components: { schemas: Record<string, JsonSchema> };
  webhooks: Record<
    string,
    { post?: { requestBody?: { content?: Record<string, { schema?: JsonSchema }> } } }
  >;
};

const components = spec.components.schemas;

function resolveRef(node: JsonSchema): JsonSchema {
  let current = node;
  const seen = new Set<string>();
  while (typeof current.$ref === "string") {
    const name = current.$ref.replace("#/components/schemas/", "");
    if (seen.has(name)) {
      throw new Error(`Circular reference at "${name}"`);
    }
    seen.add(name);
    const target = components[name];
    if (target === undefined) {
      throw new Error(`Missing component schema "${name}"`);
    }
    current = target;
  }
  return current;
}

function nullable(type: JsonSchema["type"]): boolean {
  return Array.isArray(type) && type.includes("null");
}

/** Resolves `$ref` and merges `allOf` branches into one object node. */
function flatten(node: JsonSchema): JsonSchema {
  const base = resolveRef(node);
  if (Array.isArray(base.allOf)) {
    const parts = base.allOf.map(flatten);
    const properties: Record<string, JsonSchema> = {};
    const required = new Set<string>();
    for (const part of parts) {
      Object.assign(properties, part.properties ?? {});
      for (const key of part.required ?? []) {
        required.add(key);
      }
    }
    return { type: "object", properties, required: [...required] };
  }
  return base;
}

/** Keeps a leaf value: its type and enum (for example `action` or `number`). */
function leaf(node: JsonSchema): JsonSchema {
  const flat = flatten(node);
  const out: JsonSchema = {};
  if (flat.type !== undefined) {
    out.type = flat.type;
  } else if (flat.properties !== undefined) {
    out.type = "object";
  }
  if (flat.enum !== undefined) {
    out.enum = flat.enum;
  }
  if (flat.const !== undefined) {
    out.const = flat.const;
  }
  return out;
}

function prune(node: JsonSchema, pick: true | PickTree): JsonSchema {
  if (pick === true) {
    return leaf(node);
  }
  const flat = flatten(node);
  if (flat.properties === undefined) {
    throw new Error("Cannot pick nested fields from a node without properties");
  }
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  for (const [key, subPick] of Object.entries(pick)) {
    const child = flat.properties[key];
    if (child === undefined) {
      throw new Error(`Field "${key}" is not in the official schema`);
    }
    properties[key] = prune(child, subPick);
    if ((flat.required ?? []).includes(key)) {
      required.push(key);
    }
  }
  const type: JsonSchema["type"] = nullable(flat.type) ? ["object", "null"] : "object";
  return required.length > 0
    ? { type, properties, required }
    : { type, properties };
}

type SchemaBundle = {
  $defs: Record<string, JsonSchema>;
  events: Record<string, JsonSchema>;
};

const MIN_DEF_BYTES = 40;

/** Interns repeated sub-schemas (sender, user, repository, ...) into `$defs`. */
function dedupe(events: Record<string, JsonSchema>): SchemaBundle {
  const canonical = (value: unknown): string => JSON.stringify(value);
  const counts = new Map<string, { count: number; hint: string }>();

  const visit = (node: JsonSchema | JsonSchema[] | undefined, hint: string): void => {
    if (node === undefined || typeof node !== "object") {
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        visit(item, hint);
      }
      return;
    }
    const key = canonical(node);
    if (key.length >= MIN_DEF_BYTES) {
      const entry = counts.get(key) ?? { count: 0, hint };
      entry.count += 1;
      counts.set(key, entry);
    }
    for (const [name, child] of Object.entries(node)) {
      if (name === "properties" && child !== null && typeof child === "object") {
        for (const [field, prop] of Object.entries(child as Record<string, JsonSchema>)) {
          visit(prop, field);
        }
      } else {
        visit(child as JsonSchema | JsonSchema[] | undefined, hint);
      }
    }
  };

  for (const [eventKey, schema] of Object.entries(events)) {
    visit(schema, eventKey);
  }

  const names = new Map<string, string>();
  const taken = new Set<string>();
  for (const [key, { count, hint }] of counts) {
    if (count < 2) {
      continue;
    }
    const base = hint.replace(/[^A-Za-z0-9_-]/g, "") || "def";
    let name = base;
    for (let index = 2; taken.has(name); index += 1) {
      name = `${base}${index}`;
    }
    taken.add(name);
    names.set(key, name);
  }

  const transform = (node: JsonSchema, isDefRoot = false): JsonSchema => {
    if (!isDefRoot) {
      const name = names.get(canonical(node));
      if (name !== undefined) {
        return { $ref: `#/$defs/${name}` };
      }
    }
    const out: JsonSchema = {};
    for (const [name, child] of Object.entries(node)) {
      if (name === "properties" && child !== null && typeof child === "object") {
        const properties: Record<string, JsonSchema> = {};
        for (const [field, prop] of Object.entries(child as Record<string, JsonSchema>)) {
          properties[field] = transform(prop);
        }
        out.properties = properties;
      } else {
        out[name] = child;
      }
    }
    return out;
  };

  const $defs: Record<string, JsonSchema> = {};
  for (const [key, name] of names) {
    $defs[name] = transform(JSON.parse(key) as JsonSchema, true);
  }
  const dedupedEvents: Record<string, JsonSchema> = {};
  for (const [eventKey, schema] of Object.entries(events)) {
    dedupedEvents[eventKey] = transform(schema);
  }
  return { $defs, events: dedupedEvents };
}

export function generateWebhookSchemas(): SchemaBundle {
  const events: Record<string, JsonSchema> = {};
  for (const [eventKey, pick] of Object.entries(PICK_TREES)) {
    const schema =
      spec.webhooks[eventKey]?.post?.requestBody?.content?.["application/json"]?.schema;
    if (schema === undefined) {
      throw new Error(`No webhook schema "${eventKey}" in the official OpenAPI spec`);
    }
    events[eventKey] = prune(schema, pick);
  }
  return dedupe(events);
}

if (import.meta.main) {
  const target = new URL("../src/webhook-schema.json", import.meta.url);
  await Bun.write(target, JSON.stringify(generateWebhookSchemas()) + "\n");
  console.log(`Wrote ${target.pathname} (${JSON.stringify(generateWebhookSchemas()).length} bytes)`);
}
