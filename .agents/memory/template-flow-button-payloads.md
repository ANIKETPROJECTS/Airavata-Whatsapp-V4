---
name: Template Flow button payloads
description: Required WhatsApp message components for templates that include a Flow CTA.
---

When an approved WhatsApp template includes a Flow button, every send path must include a button component with `sub_type: "flow"` and an action parameter containing a Flow token. Sending only body/header components can fail with Meta error `131009` ("Components sub_type invalid"), even when the media header is valid.

**Why:** Meta validates the button parameters from the approved template as part of the message payload; a valid media ID does not satisfy the Flow button requirement.

**How to apply:** Resolve the linked tenant Flow by its Meta Flow ID and encode its internal MongoDB ID at the start of `flow_token` (`flow_<internalId>_...`) so webhook handling can associate submitted answers with the correct Flow. Apply this to every message path, including campaign workers and direct template sends.
