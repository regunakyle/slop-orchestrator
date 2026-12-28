import Ajv2020 from "ajv/dist/2020";
import type { ValidateFunction } from "ajv";
import webhookSchemas from "./webhook-schema.json" with { type: "json" };

/**
 * Runtime validation of incoming webhook payloads.
 *
 * `src/webhook-schema.json` is generated from GitHub's official OpenAPI
 * webhooks spec by `scripts/generate-webhook-schema.ts`. It holds only the
 * fields the service reads, with the types, enums, and required flags copied
 * from the spec, so compiling it is small and fast.
 */

const ajv = new Ajv2020({
  strict: false,
  allErrors: true,
  validateFormats: false,
  validateSchema: false,
});

const bundle = webhookSchemas as {
  $defs: Record<string, object>;
  events: Record<string, object>;
};

const validators = new Map<string, ValidateFunction>();
for (const [key, schema] of Object.entries(bundle.events)) {
  validators.set(key, ajv.compile({ ...schema, $defs: bundle.$defs }));
}

/** `issue_comment` + `created` -> `issue-comment-created` (the OpenAPI webhook key). */
export function eventSchemaKey(event: string, action: string): string | null {
  const key = `${event.replaceAll("_", "-")}-${action}`;
  return validators.has(key) ? key : null;
}

export function validateEventPayload(eventKey: string, payload: unknown): boolean {
  const validate = validators.get(eventKey);
  if (validate === undefined) {
    return false;
  }
  return validate(payload) === true;
}
