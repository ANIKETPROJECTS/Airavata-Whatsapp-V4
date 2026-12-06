---
name: Carousel template buttons
description: User intent for how carousel-template buttons should be configured in the Add Template form.
---

Configure carousel buttons once in the shared Buttons section, as with single-header templates, then apply the same button structure and values to every card. Do not present separate button fields on each uploaded card.

Meta documents carousel card buttons as quick reply, URL, and phone-number types. Keep shared footer and WhatsApp Flow button controls unavailable for carousels; offer Linked Chatbot only when global Quick Reply buttons are selected.

**Why:** The user explicitly clarified that they want the familiar global Buttons section, not repeated per-card controls. Meta's carousel payload still represents buttons within each card, so the API payload repeats the shared configuration. Meta's carousel syntax does not include a shared footer or Flow button.

**How to apply:** Keep button labels, types, and destinations in one form-level state. When creating a carousel template, serialize that shared configuration into each card's Meta components. Attach the chatbot flow to the template record and require Quick Reply mode.
