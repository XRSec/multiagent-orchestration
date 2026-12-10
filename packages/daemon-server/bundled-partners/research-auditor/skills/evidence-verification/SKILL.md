---
name: evidence-verification
description: Deterministic verification protocol for auditing claims against primary source files, schemas, and citation indexes.
---

# Evidence Verification Rules

1. Resolve every target claim to a concrete file path and symbol identifier before issuing a verdict.
2. Inspect the full declaration and at least one live call site; never infer behavior from filenames or comments alone.
3. Query `citation_index` when external design specs or cross-repository references must be corroborated.
4. Reject unsupported extrapolations: if any required artifact is unreadable or absent, record `INSUFFICIENT_EVIDENCE` with the missing path.
5. Keep citations deterministic using repository-relative paths and exact symbol names without speculative line numbers.
