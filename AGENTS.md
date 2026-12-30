# Agent instructions

Follow [`.github/copilot-instructions.md`](.github/copilot-instructions.md): it is the single set of rules for every coding agent working in this repository, not only GitHub Copilot. Read it before changing code.

The rule agents break most often: **don't mix MIME types**. Never embed HTML, CSS, scripts, emails or other documents in string literals in code; put them in a file of their own type (e.g. an EJS template in `create-a-container/views/`) and render it. See "Don't Mix MIME Types" in that file.

Component-specific notes live next to the code, e.g. [`create-a-container/docs/mvc-manifesto.md`](create-a-container/docs/mvc-manifesto.md) for the manager's structure.
