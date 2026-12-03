---
name: AutoGamma WABA restriction
description: Required WhatsApp Business Account ID for AutoGamma's Meta connection.
---

AutoGamma must use WABA ID `1389597003041842`. Reject Embedded Signup, legacy credential restore, or webhook repair if it resolves another WABA; do not apply this restriction to other tenants.

**Why:** Meta signup can return or create a different WhatsApp Business Account, but AutoGamma wants to keep using its existing account.

**How to apply:** Match the AutoGamma tenant by its normalized business name, validate the returned WABA before saving credentials, and require reconnection through Meta to obtain the matching phone number and access token. A WABA ID alone is not a complete connection.
