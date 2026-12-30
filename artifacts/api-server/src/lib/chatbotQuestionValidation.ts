const PIN_CODE_RETRY_MESSAGE =
  "Please include the six-digit PIN code in your installation address before continuing.";

export function getChatbotQuestionValidationMessage(
  flowName: string,
  variable: string,
  answer: string,
): string | undefined {
  const isSouryouthSurveyAddress =
    flowName.trim().toLocaleLowerCase() === "ev charger" &&
    variable.trim() === "installation_address";

  if (!isSouryouthSurveyAddress) return undefined;

  // Indian PIN codes contain six digits and cannot start with zero.
  return /(?:^|\D)[1-9]\d{5}(?:\D|$)/.test(answer)
    ? undefined
    : PIN_CODE_RETRY_MESSAGE;
}
