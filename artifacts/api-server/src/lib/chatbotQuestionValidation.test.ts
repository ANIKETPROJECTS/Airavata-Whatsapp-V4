import assert from "node:assert/strict";
import test from "node:test";
import { getChatbotQuestionValidationMessage } from "./chatbotQuestionValidation";

test("requires an Indian six-digit PIN for the EV Charger installation address", () => {
  assert.match(
    getChatbotQuestionValidationMessage("EV CHARGER", "installation_address", "Khanna compound") ?? "",
    /six-digit PIN code/,
  );
  assert.equal(
    getChatbotQuestionValidationMessage(
      "EV CHARGER",
      "installation_address",
      "Khanna compound 421333",
    ),
    undefined,
  );
  assert.match(
    getChatbotQuestionValidationMessage("EV CHARGER", "installation_address", "Khanna 021333") ?? "",
    /six-digit PIN code/,
  );
});

test("does not apply the EV Charger address rule to other chatbot questions", () => {
  assert.equal(
    getChatbotQuestionValidationMessage("Other chatbot", "installation_address", "Khanna compound"),
    undefined,
  );
  assert.equal(
    getChatbotQuestionValidationMessage("EV CHARGER", "survey_date", "15 January"),
    undefined,
  );
});
