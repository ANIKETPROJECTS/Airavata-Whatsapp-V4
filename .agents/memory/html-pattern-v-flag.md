---
name: HTML input pattern v-flag compatibility
description: Writing phone and punctuation patterns that remain valid in modern browsers.
---

HTML `pattern` attributes are compiled with Unicode Sets (`v`-flag) semantics in current browsers. Reserved punctuation inside character classes can make otherwise familiar expressions invalid.

**Why:** An invalid pattern prevents browser validation from running correctly and logs a `Pattern attribute value ... is not a valid regular expression` error even before form submission.

**How to apply:** For literal punctuation in an HTML pattern, escape v-mode reserved characters and verify the final pattern with `new RegExp(pattern, "v")`; `\x2D` is a safe representation for a literal hyphen inside a character class.
