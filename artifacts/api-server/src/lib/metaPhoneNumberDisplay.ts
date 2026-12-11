/**
 * Keep Meta object IDs out of UI fields intended for human phone numbers.
 * WhatsApp phone numbers use E.164's maximum of 15 digits.
 */
export function safeMetaPhoneNumberDisplay(value: unknown, ...metaIds: unknown[]): string {
  if (typeof value !== "string" && typeof value !== "number") return "—";

  const displayValue = String(value).trim();
  const digits = displayValue.replace(/\D/g, "");
  if (digits.length < 7 || digits.length > 15) return "—";

  const identityDigits = metaIds
    .filter((id): id is string | number => typeof id === "string" || typeof id === "number")
    .map((id) => String(id).replace(/\D/g, ""))
    .filter(Boolean);

  if (identityDigits.includes(digits)) return "—";
  return displayValue;
}
