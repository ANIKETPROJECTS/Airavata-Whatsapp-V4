---
name: AutoGamma WABA restriction
description: Required WhatsApp Business Account ID for AutoGamma's Meta connection.
---

AutoGamma must use WABA ID `1389597003041842`. Reject Embedded Signup, legacy credential restore, or webhook repair if it resolves another WABA; do not apply this restriction to other tenants.

**Why:** Meta signup can return or create a different WhatsApp Business Account, but AutoGamma wants to keep using its existing account.

**How to apply:** Match the AutoGamma tenant by its normalized business name, prefill its existing Business Portfolio ID, validate the returned WABA before saving credentials, and require reconnection through Meta to obtain the matching phone number and access token. A WABA ID alone is not a complete connection.

AutoGamma's Embedded Signup uses Meta flow v5 to enable WhatsApp Business app onboarding. V5 can return `messaging_account_ids` and `FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING`; map the selected messaging-account ID to the app's WABA field. Other tenants remain on v4 unless their flow is intentionally migrated.

**Why:** The deployed v4 flow still returned `FINISH` with newly created accounts even when `featureType` requested app onboarding. Meta's current v5 flow enables this path by default and uses a different session payload.

**How to apply:** When changing AutoGamma's signup, preserve the v5 payload mapping and WABA guard; Meta must still show and complete the existing-account onboarding path.
