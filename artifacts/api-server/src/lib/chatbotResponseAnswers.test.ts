import assert from "node:assert/strict";
import test from "node:test";
import {
  getChatbotResponseFields,
  getExplicitChatbotResponseKeys,
  getInteractiveChatbotResponseValue,
} from "./chatbotResponseAnswers";

test("adds AC rating and parking type only for the EV CHARGER chatbot", () => {
  const flow = {
    name: "EV CHARGER",
    nodes: [
      {
        id: "charger-rating",
        type: "ctaButton",
        data: {
          label: "Charger rating",
          body: "Which AC charger rating did you receive?",
          buttons: [
            { id: "charger_7_2", title: "7.2 kW" },
            { id: "charger_11", title: "11 kW" },
          ],
        },
      },
      {
        id: "parking-type",
        type: "listReply",
        data: {
          label: "Parking type",
          body: "Which type of parking do you have?",
          sections: [{ rows: [{ id: "parking_open", title: "Open parking" }] }],
        },
      },
      {
        id: "survey-address",
        type: "question",
        data: {
          label: "Installation address",
          question: "Please share the installation address.",
          variable: "installation_address",
          saveToResponses: true,
        },
      },
    ],
  };

  assert.deepEqual(
    getChatbotResponseFields(flow).map(({ key, label }) => ({ key, label })),
    [
      { key: "ac_rating", label: "AC rating" },
      { key: "parking_type", label: "Parking type" },
      { key: "installation_address", label: "Installation address" },
    ],
  );
  assert.deepEqual(getExplicitChatbotResponseKeys(flow), [
    "ac_rating",
    "parking_type",
    "installation_address",
  ]);
  assert.deepEqual(
    getChatbotResponseFields({ ...flow, name: "Other chatbot" }).map((field) => field.key),
    ["installation_address"],
  );
});

test("stores readable option labels for button and list selections", () => {
  assert.equal(
    getInteractiveChatbotResponseValue(
      { type: "ctaButton", data: { buttons: [{ id: "charger_11", title: "11 kW" }] } },
      "charger_11",
      "11",
    ),
    "11 kW",
  );
  assert.equal(
    getInteractiveChatbotResponseValue(
      { type: "listReply", data: { sections: [{ rows: [{ id: "parking_open", title: "Open parking" }] }] } },
      "parking_open",
      "Open parking Parking open to the sky",
    ),
    "Open parking",
  );
});
