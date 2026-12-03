export const AUTOGAMMA_REQUIRED_WABA_ID = "1389597003041842";

export function getRequiredWabaId(businessName: string | undefined | null): string | null {
  const normalizedName = String(businessName ?? "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");

  return normalizedName.startsWith("autogamma")
    ? AUTOGAMMA_REQUIRED_WABA_ID
    : null;
}
