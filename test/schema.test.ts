import { describe, expect, test } from "bun:test";
import type { ValidateFunction } from "ajv";
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import { schemas } from "@octokit/openapi-webhooks";
import generatedSchemas from "../src/webhook-schema.json" with { type: "json" };
import { generateWebhookSchemas } from "../scripts/generate-webhook-schema";
import { validateEventPayload } from "../src/validation";
import {
  issueCommentPayload,
  issueOpenedPayload,
  reviewCommentPayload,
  reviewPayload,
} from "./fixtures";

/**
 * The fixtures are partial payloads: they hold only the fields the service
 * reads, not a complete GitHub delivery. To check those fields against the
 * official schema, every `required` list is removed before compiling; a field
 * that is present must still match its schema type, enum, and nested shape.
 */
type OpenApiWebhooks = {
  components: Record<string, unknown>;
  webhooks: Record<
    string,
    { post?: { requestBody?: { content?: Record<string, { schema?: unknown }> } } }
  >;
};

const spec = schemas["api.github.com"] as unknown as OpenApiWebhooks;

function stripRequired(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripRequired);
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      if (key === "required" && Array.isArray(child)) {
        continue;
      }
      out[key] = stripRequired(child);
    }
    return out;
  }
  return value;
}

function validators(): (eventKey: string) => ValidateFunction {
  const ajv = new Ajv2020({
    strict: false,
    allErrors: true,
    validateFormats: false,
    validateSchema: false,
  });
  addFormats(ajv);
  const components = stripRequired(spec.components);
  const cache = new Map<string, ValidateFunction>();

  return (eventKey) => {
    const cached = cache.get(eventKey);
    if (cached !== undefined) {
      return cached;
    }
    const schema = spec.webhooks[eventKey]?.post?.requestBody?.content?.["application/json"]?.schema;
    if (schema === undefined) {
      throw new Error(`No webhook schema for "${eventKey}" in the official OpenAPI spec`);
    }
    const validate = ajv.compile({ ...(schema as object), components });
    cache.set(eventKey, validate);
    return validate;
  };
}

const validateEvent = validators();

function expectValid(eventKey: string, payload: unknown): void {
  const validate = validateEvent(eventKey);
  const ok = validate(payload);
  expect(ok ? [] : validate.errors).toEqual([]);
}

describe("fixture fields match GitHub's official OpenAPI webhook schemas", () => {
  test("issue_comment created and edited", () => {
    expectValid("issue-comment-created", issueCommentPayload());
    expectValid("issue-comment-created", issueCommentPayload({ isPullRequest: true }));
    expectValid(
      "issue-comment-created",
      issueCommentPayload({ sender: { login: "slop-agent[bot]", type: "Bot" } }),
    );
    expectValid("issue-comment-created", issueCommentPayload({ repo: "someone/else" }));
    expectValid("issue-comment-edited", issueCommentPayload({ action: "edited" }));
  });

  test("pull_request_review_comment created", () => {
    expectValid("pull-request-review-comment-created", reviewCommentPayload());
    expectValid(
      "pull-request-review-comment-created",
      reviewCommentPayload({ prAuthor: "slop-agent[bot]" }),
    );
  });

  test("pull_request_review submitted and edited", () => {
    expectValid("pull-request-review-submitted", reviewPayload());
    expectValid("pull-request-review-edited", reviewPayload({ action: "edited" }));
  });

  test("issues opened", () => {
    expectValid("issues-opened", issueOpenedPayload());
    expectValid("issues-opened", issueOpenedPayload({ issueBody: "no mention here" }));
  });

  test("wrong field types and action names fail", () => {
    const validate = validateEvent("issue-comment-created");
    expect(validate({ ...issueCommentPayload(), action: "closed" })).toBe(false);
    expect(
      validate({
        ...issueCommentPayload(),
        issue: { ...issueCommentPayload().issue, number: "7" },
      }),
    ).toBe(false);
    expect(
      validate({
        ...issueCommentPayload(),
        repository: { full_name: 123 },
      }),
    ).toBe(false);
  });
});

describe("generated request schema (src/webhook-schema.json)", () => {
  test("matches the official OpenAPI spec", () => {
    expect(generatedSchemas as unknown).toEqual(generateWebhookSchemas());
  });

  test("accepts the fixtures at runtime", () => {
    expect(validateEventPayload("issue-comment-created", issueCommentPayload())).toBe(true);
    expect(validateEventPayload("pull-request-review-comment-created", reviewCommentPayload())).toBe(
      true,
    );
    expect(validateEventPayload("pull-request-review-submitted", reviewPayload())).toBe(true);
    expect(validateEventPayload("issues-opened", issueOpenedPayload())).toBe(true);
    expect(validateEventPayload("unknown-event", {})).toBe(false);
  });

  test("rejects a payload with a missing or wrongly typed field", () => {
    const payload = issueCommentPayload();
    expect(validateEventPayload("issue-comment-created", { action: "created" })).toBe(false);
    expect(
      validateEventPayload("issue-comment-created", {
        ...payload,
        issue: { ...payload.issue, number: "7" },
      }),
    ).toBe(false);
    expect(validateEventPayload("issue-comment-created", { ...payload, action: "closed" })).toBe(
      false,
    );
  });
});
