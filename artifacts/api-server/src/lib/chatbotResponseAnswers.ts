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
  name?: string;
  nodes?: Array<{
    id?: string;
    type?: string;
    data?: Record<string, unknown>;
  }>;
};

export type ChatbotResponseFieldDefinition = {
  key: string;
  label: string;
  prompt: string;
  nodeId: string;
  options?: string[];
};

export function getChatbotResponseFields(flow: ResponseCaptureFlow): ChatbotResponseFieldDefinition[] {
  const isEvCharger = flow.name?.trim().toLocaleLowerCase() === "ev charger";
  const fields: ChatbotResponseFieldDefinition[] = [];
  const seen = new Set<string>();

  for (const node of flow.nodes ?? []) {
    const data = node.data ?? {};
    let field: ChatbotResponseFieldDefinition | undefined;

    if (node.type === "question" && data["saveToResponses"] === true) {
      const key = String(data["variable"] ?? "").trim();
      if (!/^[A-Za-z][A-Za-z0-9_]{0,59}$/.test(key)) continue;
      field = {
        key,
        label: String(data["label"] ?? data["question"] ?? key).trim().slice(0, 100) || key,
        prompt: String(data["question"] ?? "").trim(),
        nodeId: String(node.id ?? ""),
      };
    } else if (isEvCharger && node.type === "ctaButton") {
      const searchable = `${String(data["label"] ?? "")} ${String(data["body"] ?? "")}`.toLocaleLowerCase();
      if (!searchable.includes("charger") || !searchable.includes("rating")) continue;
      const buttons = Array.isArray(data["buttons"])
        ? (data["buttons"] as Array<{ title?: unknown }>).flatMap((button) =>
            typeof button.title === "string" && button.title.trim() ? [button.title.trim()] : [],
          )
        : [];
      field = {
        key: "ac_rating",
        label: "AC rating",
        prompt: String(data["body"] ?? "").trim(),
        nodeId: String(node.id ?? ""),
        ...(buttons.length ? { options: buttons } : {}),
      };
    } else if (isEvCharger && node.type === "listReply") {
      const searchable = `${String(data["label"] ?? "")} ${String(data["body"] ?? "")}`.toLocaleLowerCase();
      if (!searchable.includes("parking type")) continue;
      const sections = Array.isArray(data["sections"])
        ? (data["sections"] as Array<{ rows?: Array<{ title?: unknown }> }>)
        : [];
      const options = sections.flatMap((section) =>
        (section.rows ?? []).flatMap((row) =>
          typeof row.title === "string" && row.title.trim() ? [row.title.trim()] : [],
        ),
      );
      field = {
        key: "parking_type",
        label: "Parking type",
        prompt: String(data["body"] ?? "").trim(),
        nodeId: String(node.id ?? ""),
        ...(options.length ? { options } : {}),
      };
    }

    if (field && !seen.has(field.key)) {
      fields.push(field);
      seen.add(field.key);
    }
  }

  return fields.slice(0, 40);
}

export function getExplicitChatbotResponseKeys(flow: ResponseCaptureFlow): string[] {
  return getChatbotResponseFields(flow).map((field) => field.key);
}

export function getInteractiveChatbotResponseValue(
  node: { type: string; data: Record<string, unknown> },
  replyId: string,
  fallbackText: string | undefined,
): string {
  if (node.type === "ctaButton" && Array.isArray(node.data["buttons"])) {
    const matchingButton = (node.data["buttons"] as Array<{ id?: unknown; title?: unknown }>).find(
      (button) => String(button.id ?? "") === replyId,
    );
    if (typeof matchingButton?.title === "string" && matchingButton.title.trim()) {
      return matchingButton.title.trim();
    }
  }

  if (node.type === "listReply" && Array.isArray(node.data["sections"])) {
    const sections = node.data["sections"] as Array<{
      rows?: Array<{ id?: unknown; title?: unknown }>;
    }>;
    for (const row of sections.flatMap((section) => section.rows ?? [])) {
      if (String(row.id ?? "") === replyId && typeof row.title === "string" && row.title.trim()) {
        return row.title.trim();
      }
    }
  }

  return fallbackText?.trim() || replyId;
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
