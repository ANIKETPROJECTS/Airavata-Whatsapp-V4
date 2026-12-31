import assert from "node:assert/strict";
import test from "node:test";
import {
  exceedsMetaTemplateBodyLimit,
  MAX_META_TEMPLATE_BODY_CHARACTERS,
} from "./templateBodyLimit";

test("allows a template body at Meta's 1,024-character limit", () => {
  assert.equal(
    exceedsMetaTemplateBodyLimit("x".repeat(MAX_META_TEMPLATE_BODY_CHARACTERS)),
    false,
  );
});

test("rejects a template body longer than Meta's limit", () => {
  assert.equal(
    exceedsMetaTemplateBodyLimit("x".repeat(MAX_META_TEMPLATE_BODY_CHARACTERS + 1)),
    true,
  );
});

test("does not treat non-text input as an over-limit body", () => {
  assert.equal(exceedsMetaTemplateBodyLimit(undefined), false);
  assert.equal(exceedsMetaTemplateBodyLimit(1025), false);
});
