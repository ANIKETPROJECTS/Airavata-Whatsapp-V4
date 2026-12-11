import assert from "node:assert/strict";
import test from "node:test";
import { safeMetaPhoneNumberDisplay } from "./metaPhoneNumberDisplay";

test("keeps a formatted WhatsApp phone number", () => {
  assert.equal(safeMetaPhoneNumberDisplay("+1 415-555-2671", "987654321012345"), "+1 415-555-2671");
});

test("hides a long Meta identifier instead of rendering it as a phone number", () => {
  assert.equal(safeMetaPhoneNumberDisplay("1597325976787706"), "—");
});

test("hides a phone-number-shaped value when it matches a Meta object ID", () => {
  assert.equal(safeMetaPhoneNumberDisplay("987654321012345", "987654321012345"), "—");
});

test("allows a valid E.164-length number when it differs from known Meta IDs", () => {
  assert.equal(safeMetaPhoneNumberDisplay("+123456789012345", "987654321012345"), "+123456789012345");
});
