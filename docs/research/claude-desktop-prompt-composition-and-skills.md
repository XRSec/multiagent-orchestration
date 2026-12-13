---
doc_id: CLAUDE-DESKTOP-PROMPT-COMPOSITION-SKILLS
status: CURRENT
version: 1.0.0
last_verified: 2026-12-13
language: en-US
target_app: Claude Desktop v18.19841.1 (Electron / Vite)
---

# Claude Desktop Prompt Composition, KV-Cache Prefix Preservation & Progressive Skill Sharding

Reverse-engineering audit of `/Applications/Claude.app` (`v18.19841.1`, `app/.vite/build/`, `app/resources/bundled-skills/`, `app/resources/frame/types/`, and `ion-dist/assets/v1/`) detailing the layered system prompt assembly order, explicit `{{promptCacheBoundary}}` KV-cache preservation, and on-demand `.skill` / `reference/*.md` progressive sharding.

---

## 1. Layered System Prompt Assembly & Override Pipeline

Claude Desktop separates prompt construction across **three coordination layers** (`v1/shared-45-DbF74UH9.js`, `build/index.chunk-BmMbNDdU.js`, `build/index.chunk-ducNhpDm.js`, `build/index.chunk--RZzvKbM.js`):

1. **Base Template & Section Registry (`build/index.chunk-BLMAxoB7.js`)**:
   - Core system prompt is structured as deterministic XML-delimited sections split by a single explicit `{{promptCacheBoundary}}` marker (`@27805`).
2. **Organization & Variant Overrides (`coworkSyspromptMap` & `spSectionPrompts`)**:
   - Renderer (`v1/shared-45-DbF74UH9.js` `@85746`, `@86810`) fetches `cowork_sysprompt_map` (`keys: Record<string, { mode: "replace" | "append", text: string }>`, `models` variant mapping) and `spSectionPrompts` (`memoryGuidelinesTemplate`, `imagineSystemPrompt`).
   - Main process (`build/index.chunk-C9Taz8Ws.js` `@4570`) enforces a **hard invariant** on `replace`-mode variants:
     ```js
     if (t.mode === "replace" && !t.text.includes("{{promptCacheBoundary}}"))
       throw Error(`SP_VARIANTS.${e}: replace-mode text must contain {{promptCacheBoundary}}`);
     ```
3. **Session & Renderer Dynamic Appends (`systemPromptRendererAppends`)**:
   - `v1/shared-45-DbF74UH9.js` (`@172009`) and `build/index.chunk-BmMbNDdU.js` (`@12040`) pass `systemPromptRendererAppends: string[]`, `appendSystemPrompt`, `planModeInstructions`, and `appendSubagentSystemPrompt` (`build/index.chunk--RZzvKbM.js` `@256274`, `v1/c30db9bec-CC83_J3F.js` `@190748`) into session startup, strictly after the cached prefix.
   - `build/index.chunk-BmMbNDdU.js` (`@13508`) tracks `builtGen` and recomputes `builtSystemPrompt` only when org/account/section-prompt inputs change, preventing accidental cache busting mid-session.

---

## 2. Exact KV-Cache Prefix Ordering (`{{promptCacheBoundary}}`)

Extracted verbatim from `build/index.chunk-BLMAxoB7.js` (`@27805`–`@28858`):

### 2.1 Static Prefix (Pre-`{{promptCacheBoundary}}` — Cached Byte-0 Prefix)
Ordered from most invariant behavioral rules to tool/artifact contracts:
1. `<application_details>`
2. `<claude_behavior>`
   - `<product_information>` (with static `<env>` product descriptors)
   - `<refusal_handling>`, `<legal_and_financial_advice>`
   - `<tone_and_formatting>` (including `<lists_and_bullets>`)
   - `<user_wellbeing>`, `<evenhandedness>`, `<responding_to_mistakes_and_criticism>`
   - `<knowledge_cutoff>` (with `<country>`, `<company>`)
   - `<tool_result_safety>`
3. `<ask_user_question_tool>`
4. `<todo_list_tool>` (with `<verification_step>`)
5. `<citation_requirements>`
6. `<computer_use>` (with `<file_creation_advice>`, `<unnecessary_computer_use_avoidance>`, `<web_content_restrictions>`, `<suggesting_claude_actions>`)
7. `<artifacts>` (in-memory storage rules, no `<artifact>`/`<antartifact>` leakage)
8. **`{{promptCacheBoundary}}`** — KV-cache breakpoint separating stable prefix from session-volatile context.

### 2.2 Dynamic Suffix (Post-`{{promptCacheBoundary}}` — Per-Session / Per-Turn Volatile Tail)
1. `<skills>` + `<available_skills>` — lightweight manifest of skill names, trigger descriptions, and `{{skillsDir}}` paths (never full `SKILL.md` bodies).
2. `<high_level_computer_use_explanation>` — sandboxed Linux / Read / Write / Edit / Bash tool overview.
3. `<file_handling_rules>`, `<working_with_user_files>`, `<notes_on_user_uploaded_files>`
4. `<producing_outputs>`, `<sharing_files>`, `<good_file_sharing_examples>`
5. `<package_management>`, `<examples>`, `<additional_skills_reminder>`
6. `<env>` — volatile runtime metadata (`{{currentDateTime}}`, workspace mounts, active session context).

---

## 3. Bundled `.skill` Archives & Progressive `reference/*.md` Sharding

### 3.1 `resources/bundled-skills/` (`manifest.json` + `.skill` ZIPs)
`app/resources/bundled-skills/manifest.json` (`agentSkillsRef: "1796149837"`) declares 7 `"tier": "always"` skills:
- `docx.skill` (174 KB), `pptx.skill` (187 KB), `xlsx.skill` (173 KB), `pdf.skill` (25 KB), `pdf-reading.skill` (8 KB), `frontend-design.skill` (8 KB), `draft-design-system.skill` (53 KB).
- Each `.skill` file is a standard **ZIP archive** (e.g., `docx.skill` contains `docx/SKILL.md` (9.3 KB), `docx/LICENSE.txt`, `docx/scripts/{merge_runs,comment,accept_changes}.py`, XML templates, and `docx/scripts/office/validators/*.py`).
- **Two-Stage Loading**: Only `manifest.json` trigger descriptions enter `<available_skills>` in the system prompt. The `<skills>` instruction explicitly directs Claude to call `Read` on `{{skillsDir}}/skills/<name>/SKILL.md` *before* writing code or running tools (`build/index.chunk-BLMAxoB7.js` `@28858`).

### 3.2 `resources/frame/types/{design,slides}/` Progressive Reference Sharding
For complex interactive artifact types (`design` canvas and `slides` deck), Claude Desktop applies **micro-kernel sharding**:
- **Entry Router (`SKILL.md`)**: Kept compact (`design/SKILL.md`: 145 lines; `slides/SKILL.md`: 143 lines), encoding only hard invariants (file schema, write-root rules, publish call protocol) and explicit `Read` pointers to domain shards.
- **On-Demand Domain Shards (`artifact-type/reference/*.md`)**:
  - `design`: 14 reference files (`brand-colors.md`, `brand-typography.md`, `craft.md`, `design-system-components.md`, `diagrams.md`, `format.md`, `make-from-this.md`, `print.md`, `questions.md`, `shaders.md`, `view-state.md`, plus Google Fonts JSON catalogs).
  - `slides`: 15 reference files (`craft.md`, `deck-files.md`, `diagram-recipes.md`, `diagrams.md`, `fonts.md`, `format.md`, `images.md`, `layout.md`, `photo-library.md`, `questions.md`, `styles.md`, `view-state.md`, `viewer.md`, plus Google Fonts JSON catalogs).
- **Token-Budget Payoff**: Heavy domain rules (e.g., `design-system-components.md` or `viewer.md`) consume **0 prompt tokens** unless the active task actually invokes that workflow step.

---

## 4. MBot Actionable Takeaways

1. **Enforce `{{promptCacheBoundary}}` Invariant**: Mirror Claude Desktop's `replace`-mode assertion in MBot's prompt compiler—keep behavioral rules, tool schemas, and static skill manifests *before* the cache boundary, and isolate volatile timestamps, active group workspace paths, and dynamic `systemPromptRendererAppends` *after* it.
2. **Adopt Two-Stage Skill & Reference Sharding**: Keep MBot's system prompt skill index to compact `(name, trigger, path)` tuples and split large domain guides into `SKILL.md` + `reference/*.md` shards loaded on demand via `read_file`.
