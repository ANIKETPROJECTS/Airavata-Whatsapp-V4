import test from "node:test";
import assert from "node:assert/strict";
import { AUTOGAMMA_REQUIRED_WABA_ID, getRequiredWabaId } from "./tenantWabaPolicy";

test("requires the configured WABA for AutoGamma name variants", () => {
  assert.equal(getRequiredWabaId("AutoGamma"), AUTOGAMMA_REQUIRED_WABA_ID);
  assert.equal(getRequiredWabaId("AUTO GAMMA"), AUTOGAMMA_REQUIRED_WABA_ID);
  assert.equal(getRequiredWabaId("AutoGamma Technologies"), AUTOGAMMA_REQUIRED_WABA_ID);
});

test("does not constrain other tenant names", () => {
  assert.equal(getRequiredWabaId("Airavata"), null);
  assert.equal(getRequiredWabaId(null), null);
});
