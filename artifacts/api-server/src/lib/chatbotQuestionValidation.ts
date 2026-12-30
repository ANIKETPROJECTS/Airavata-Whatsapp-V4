const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

export type ChatbotQuestionValidationType =
  | "none"
  | "indian_pin"
  | "survey_date"
  | "survey_time";

const EV_CHARGER_DEFAULT_VALIDATION: Record<string, ChatbotQuestionValidationType> = {
  installation_address: "indian_pin",
  survey_date: "survey_date",
  survey_time: "survey_time",
};

export function getDefaultChatbotQuestionValidationType(
  flowName: string,
  variable: string,
): ChatbotQuestionValidationType {
  if (flowName.trim().toLocaleLowerCase() !== "ev charger") return "none";
  return EV_CHARGER_DEFAULT_VALIDATION[variable.trim()] ?? "none";
}

function monthNumber(value: string): number | undefined {
  const month = value.toLocaleLowerCase().replace(/\.$/, "");
  const index = MONTHS.findIndex((name) => name === month || (month.length >= 3 && name.startsWith(month)));
  return index >= 0 ? index + 1 : undefined;
}

function isValidCalendarDate(dayValue: string, monthValue: string | number, yearValue?: string): boolean {
  const day = Number(dayValue);
  const month = typeof monthValue === "number" ? monthValue : monthNumber(monthValue);
  const year = yearValue ? Number(yearValue) : 2000;
  if (!month || !Number.isInteger(day) || !Number.isInteger(year) || year < 1900 || year > 2200) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function hasClearSurveyDate(answer: string): boolean {
  const value = answer.trim().replace(/,/g, "").replace(/\s+/g, " ");

  const iso = value.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (iso) return isValidCalendarDate(iso[3], Number(iso[2]), iso[1]);

  const numeric = value.match(/^(\d{1,2})[/.-](\d{1,2})(?:[/.-](\d{2,4}))?$/);
  if (numeric) {
    const year = numeric[3]
      ? numeric[3].length === 2
        ? String(2000 + Number(numeric[3]))
        : numeric[3]
      : undefined;
    return isValidCalendarDate(numeric[1], Number(numeric[2]), year);
  }

  const dayFirst = value.match(/^(\d{1,2})(?:st|nd|rd|th)?\s+([a-zA-Z]+)(?:\s+(\d{4}))?$/i);
  if (dayFirst) return isValidCalendarDate(dayFirst[1], dayFirst[2], dayFirst[3]);

  const monthFirst = value.match(/^([a-zA-Z]+)\s+(\d{1,2})(?:st|nd|rd|th)?(?:\s+(\d{4}))?$/i);
  return monthFirst ? isValidCalendarDate(monthFirst[2], monthFirst[1], monthFirst[3]) : false;
}

function hasClearSurveyTime(answer: string): boolean {
  const value = answer.trim().replace(/\./g, "").replace(/\s+/g, " ");
  const twelveHour = value.match(/^(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*(am|pm)$/i);
  if (twelveHour) return true;
  const twentyFourHour = value.match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  return Boolean(twentyFourHour);
}

export function getChatbotQuestionValidationMessage(
  flowName: string,
  variable: string,
  answer: string,
  configuredValidationType?: string,
): string | undefined {
  const normalizedConfiguredType = configuredValidationType?.trim().toLocaleLowerCase();
  const validationType = normalizedConfiguredType && normalizedConfiguredType !== "none"
    ? normalizedConfiguredType
    : normalizedConfiguredType === "none"
      ? "none"
      : getDefaultChatbotQuestionValidationType(flowName, variable);

  switch (validationType) {
    case "indian_pin":
      // Indian PIN codes contain six digits and cannot start with zero.
      return /(?:^|\D)[1-9]\d{5}(?:\D|$)/.test(answer)
        ? undefined
        : "Please include the six-digit PIN code in your installation address before continuing.";
    case "survey_date":
      return hasClearSurveyDate(answer)
        ? undefined
        : "Please enter a full survey date, such as 15 January or 15/01/2027.";
    case "survey_time":
      return hasClearSurveyTime(answer)
        ? undefined
        : "Please enter a clear time, such as 11:00 AM or 14:30.";
    case "none":
    default:
      return undefined;
  }
}
