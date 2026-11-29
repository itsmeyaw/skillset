---
"@itsmeyaw/skillset": patch
---

Registry placeholders such as `{token}` that the server does not declare now become inputs instead of reaching the Agent as literal text. One in a header value is a secret input and is written as an env reference.
