---
name: Meta template media uploads
description: The distinction between regular WhatsApp media IDs and template header example handles.
---

Template image, video, and document examples must use the handle returned by Meta's resumable `/uploads` flow, then be sent as `components[].example.header_handle`. The media ID from the phone-number `/media` endpoint is for message sending and is not the same reference.

For campaigns, the approved template's header sample is not directly a message media ID. When no replacement is selected, fetch and upload that approved sample through the phone-number `/media` endpoint, then store and reuse the returned media ID for campaign recipients.

**Why:** Meta uses separate upload flows for message attachments and template samples; using the regular media ID can make an otherwise valid template submission fail.

**How to apply:** Keep template header uploads tenant-scoped and strict-credentialed, validate type and size before upload, and clear any previously uploaded handle whenever the selected header type changes. Campaigns may offer the template sample as the default and an optional replacement; never pass the template sample handle directly as a message media ID. Share the resulting regular media ID across that campaign's sends. Signed sample URLs may report `application/octet-stream`; normalize known document samples to a supported MIME type such as `application/pdf` before uploading for delivery.