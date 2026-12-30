export type ChatbotQuestionPrompt = {
  key: string;
  prompt: string;
  options?: string[];
};

export type ChatbotTranscriptMessage = {
  direction: string;
  body?: string | null;
};

function normalizeMessage(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLocaleLowerCase();
}

function isMissingAnswer(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === "string" && value.trim() === "");
}

export function reconstructChatbotAnswers(
  questions: ChatbotQuestionPrompt[],
  messages: ChatbotTranscriptMessage[],
  currentAnswers: Record<string, unknown>,
): Record<string, unknown> {
  const answers = { ...currentAnswers };
  const normalizedQuestions = questions
    .map((question) => ({ ...question, normalizedPrompt: normalizeMessage(question.prompt) }))
    .filter((question) => question.key && question.normalizedPrompt);
  const allPrompts = new Set(normalizedQuestions.map((question) => question.normalizedPrompt));
  let cursor = 0;

  for (const question of normalizedQuestions) {
    if (!isMissingAnswer(answers[question.key])) continue;

    const promptIndex = messages.findIndex((message, index) =>
      index >= cursor &&
      message.direction === "OUTBOUND" &&
      typeof message.body === "string" &&
      normalizeMessage(message.body) === question.normalizedPrompt,
    );
    if (promptIndex < 0) continue;

    let nextQuestionPromptIndex = messages.length;
    for (let index = promptIndex + 1; index < messages.length; index++) {
      const message = messages[index];
      if (
        message.direction === "OUTBOUND" &&
        typeof message.body === "string" &&
        allPrompts.has(normalizeMessage(message.body))
      ) {
        nextQuestionPromptIndex = index;
        break;
      }
    }

    // Use the last customer reply before the next configured question. This
    // preserves a corrected answer when the bot asks the customer to retry.
    let answerIndex = -1;
    for (let index = promptIndex + 1; index < nextQuestionPromptIndex; index++) {
      if (messages[index].direction === "INBOUND" && messages[index].body?.trim()) {
        answerIndex = index;
      }
    }

    if (answerIndex >= 0) {
      const answer = messages[answerIndex].body!.trim();
      const normalizedAnswer = normalizeMessage(answer);
      const matchingOption = question.options?.find((option) => {
        const normalizedOption = normalizeMessage(option);
        return normalizedAnswer === normalizedOption ||
          normalizedAnswer.startsWith(`${normalizedOption} `);
      });
      answers[question.key] = (matchingOption ?? answer).slice(0, 1000);
      cursor = answerIndex + 1;
    } else {
      cursor = promptIndex + 1;
    }
  }

  return answers;
}
