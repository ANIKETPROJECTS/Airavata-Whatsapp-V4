const LEGACY_RESPONSE_KEYS = [
  "selected_option",
  "selected_option_id",
  "button_reply",
  "button_reply_id",
  "customer_name",
  "size",
  "quantity",
  "delivery_address",
  "postal_code",
];

type ResponseCaptureFlow = {
  nodes?: Array<{
    type?: string;
    data?: Record<string, unknown>;
  }>;
};

export function getExplicitChatbotResponseKeys(flow: ResponseCaptureFlow): string[] {
  return [
    ...new Set(
      (flow.nodes ?? [])
        .filter((node) => node.type === "question" && node.data?.["saveToResponses"] === true)
        .map((node) => String(node.data?.["variable"] ?? "").trim())
        .filter((key) => /^[A-Za-z][A-Za-z0-9_]{0,59}$/.test(key)),
    ),
  ].slice(0, 40);
}

export function collectChatbotResponseAnswers(
  flow: ResponseCaptureFlow,
  variables: Record<string, unknown>,
): Record<string, string | number | boolean> {
  const responseKeys = [...new Set([...LEGACY_RESPONSE_KEYS, ...getExplicitChatbotResponseKeys(flow)])];

  return Object.fromEntries(
    responseKeys
      .filter((key) =>
        variables[key] !== undefined &&
        variables[key] !== null &&
        ["string", "number", "boolean"].includes(typeof variables[key]),
      )
      .map((key) => [
        key,
        typeof variables[key] === "string" ? String(variables[key]).slice(0, 1000) : variables[key],
      ]),
  ) as Record<string, string | number | boolean>;
}
