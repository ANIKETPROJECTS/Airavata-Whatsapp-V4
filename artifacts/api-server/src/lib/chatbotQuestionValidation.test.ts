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

test("requires a complete, valid survey date instead of accepting a day alone", () => {
  assert.match(
    getChatbotQuestionValidationMessage("EV CHARGER", "survey_date", "12") ?? "",
    /full survey date/,
  );
  assert.match(
    getChatbotQuestionValidationMessage("EV CHARGER", "survey_date", "12 12") ?? "",
    /full survey date/,
  );
  assert.match(
    getChatbotQuestionValidationMessage("EV CHARGER", "survey_date", "32 January") ?? "",
    /full survey date/,
  );
  assert.equal(getChatbotQuestionValidationMessage("EV CHARGER", "survey_date", "15 January"), undefined);
  assert.equal(getChatbotQuestionValidationMessage("EV CHARGER", "survey_date", "15/01/2027"), undefined);
  assert.equal(getChatbotQuestionValidationMessage("EV CHARGER", "survey_date", "2027-01-15"), undefined);
});

test("requires an unambiguous survey time instead of accepting an hour alone", () => {
  assert.match(
    getChatbotQuestionValidationMessage("EV CHARGER", "survey_time", "12") ?? "",
    /clear time/,
  );
  assert.match(
    getChatbotQuestionValidationMessage("EV CHARGER", "survey_time", "25:90") ?? "",
    /clear time/,
  );
  assert.equal(getChatbotQuestionValidationMessage("EV CHARGER", "survey_time", "2 pm"), undefined);
  assert.equal(getChatbotQuestionValidationMessage("EV CHARGER", "survey_time", "11:00 AM"), undefined);
  assert.equal(getChatbotQuestionValidationMessage("EV CHARGER", "survey_time", "14:30"), undefined);
});

test("does not apply the EV Charger answer rules to other chatbots or fields", () => {
  assert.equal(
    getChatbotQuestionValidationMessage("Other chatbot", "installation_address", "Khanna compound"),
    undefined,
  );
  assert.equal(
    getChatbotQuestionValidationMessage("EV CHARGER", "survey_date", "15 January"),
    undefined,
  );
  assert.equal(
    getChatbotQuestionValidationMessage("EV CHARGER", "customer_name", "John"),
    undefined,
  );
  assert.match(
    getChatbotQuestionValidationMessage("Other chatbot", "anything", "12", "survey_time") ?? "",
    /clear time/,
  );
  assert.equal(
    getChatbotQuestionValidationMessage("EV CHARGER", "survey_time", "12", "none"),
    undefined,
  );
});
