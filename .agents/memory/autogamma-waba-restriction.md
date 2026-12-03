---
name: AutoGamma WABA restriction
description: Required WhatsApp Business Account ID for AutoGamma's Meta connection.
---

AutoGamma must use WABA ID `1389597003041842`. Reject Embedded Signup, legacy credential restore, or webhook repair if it resolves another WABA; do not apply this restriction to other tenants.

**Why:** Meta signup can return or create a different WhatsApp Business Account, but AutoGamma wants to keep using its existing account.

**How to apply:** Match the AutoGamma tenant by its normalized business name, assign Airavata as partner to the existing Messaging account before Embedded Signup, then validate the returned WABA before saving credentials. A WABA ID alone is not a complete connection.

AutoGamma's Embedded Signup uses Meta flow v5 to enable WhatsApp Business app onboarding. V5 can return `messaging_account_ids` and `FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING`; map the selected messaging-account ID to the app's WABA field. Other tenants remain on v4 unless their flow is intentionally migrated.

**Why:** The signup kept creating a new Messaging account until Airavata was assigned as a partner to AutoGamma's existing account. The current v5 flow also uses a different session payload.

**How to apply:** When changing AutoGamma's signup, preserve the v5 payload mapping and WABA guard, and ensure partner assignment happens before the signup is launched.

Assign Airavata Technologies as a partner to AutoGamma's existing Messaging account before running Embedded Signup. Share the linked WhatsApp account too if Meta requests it. The user confirmed this sequence let signup connect to the existing account successfully.

**Why:** Without partner assignment, Embedded Signup created a new account; once assigned, it could use the existing account.

**How to apply:** Assign the partner before signup, use the existing account's ID, keep the server-side WABA restriction, and complete OAuth so Airavata stores a valid tenant-scoped credential.
