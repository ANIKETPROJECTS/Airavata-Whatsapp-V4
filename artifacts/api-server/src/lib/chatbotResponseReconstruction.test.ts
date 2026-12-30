import assert from "node:assert/strict";
import test from "node:test";
import { reconstructChatbotAnswers } from "./chatbotResponseReconstruction";

test("reconstructs saved answers from the Live Chat transcript in question order", () => {
  const answers = reconstructChatbotAnswers(
    [
      { key: "ac_rating", prompt: "Which AC charger rating did you receive?", options: ["7.2 kW", "11 kW"] },
      { key: "parking_type", prompt: "Which type of parking do you have?", options: ["Open parking", "Covered parking"] },
      { key: "customer_name", prompt: "What name should we put on the site survey request?" },
      { key: "installation_address", prompt: "Please share the complete installation address, including locality and PIN code." },
      { key: "survey_date", prompt: "What is your preferred site survey date? For example: 15 January." },
      { key: "survey_time", prompt: "What time works best for the survey? For example: 11:00 AM." },
    ],
    [
      { direction: "OUTBOUND", body: "Which AC charger rating did you receive?" },
      { direction: "INBOUND", body: "11 kW" },
      { direction: "OUTBOUND", body: "Which type of parking do you have?" },
      { direction: "INBOUND", body: "Open parking Parking open to the sky" },
      { direction: "OUTBOUND", body: "What name should we put on the site survey request?" },
      { direction: "INBOUND", body: "Abhijeet" },
      { direction: "OUTBOUND", body: "Please share the complete installation address, including locality and PIN code." },
      { direction: "INBOUND", body: "Khanna compound" },
      { direction: "OUTBOUND", body: "Please include the six-digit PIN code in your installation address before continuing." },
      { direction: "INBOUND", body: "Khanna compound 421333" },
      { direction: "OUTBOUND", body: "What is your preferred site survey date? For example: 15 January." },
      { direction: "INBOUND", body: "15 January" },
      { direction: "OUTBOUND", body: "What time works best for the survey? For example: 11:00 AM." },
      { direction: "INBOUND", body: "2 pm" },
    ],
    {},
  );

  assert.deepEqual(answers, {
    ac_rating: "11 kW",
    parking_type: "Open parking",
    customer_name: "Abhijeet",
    installation_address: "Khanna compound 421333",
    survey_date: "15 January",
    survey_time: "2 pm",
  });
});

test("preserves already saved answers and leaves unanswered fields empty", () => {
  const answers = reconstructChatbotAnswers(
    [
      { key: "customer_name", prompt: "What name should we put on the site survey request?" },
      { key: "installation_address", prompt: "Please share the installation address." },
    ],
    [{ direction: "OUTBOUND", body: "Please share the installation address." }],
    { customer_name: "Saved name" },
  );

  assert.deepEqual(answers, { customer_name: "Saved name" });
});
