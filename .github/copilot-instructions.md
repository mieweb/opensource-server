## Code Quality Principles

### 🎯 DRY (Don't Repeat Yourself)
- **Never duplicate code**: If you find yourself copying code, extract it into a reusable function
- **Single source of truth**: Each piece of knowledge should have one authoritative representation
- **Refactor mercilessly**: When you see duplication, eliminate it immediately
- **Shared utilities**: Common patterns should be abstracted into utility functions

### 💋 KISS (Keep It Simple, Stupid)
- **Simple solutions**: Prefer the simplest solution that works
- **Avoid over-engineering**: Don't add complexity for hypothetical future needs
- **Clear naming**: Functions and variables should be self-documenting
- **Small functions**: Break down complex functions into smaller, focused ones
- **Readable code**: Code should be obvious to understand at first glance

### 🧹 Folder Philosophy
- **Clear purpose**: Every folder should have a main thing that anchors its contents.
- **No junk drawers**: Don’t leave loose files without context or explanation.
- **Explain relationships**: If it’s not elegantly obvious how files fit together, add a README or note.
- **Immediate clarity**: Opening a folder should make its organizing principle clear at a glance.

### ⚛️ React Components
- **One component per file**: Every React component lives in its own file named after the component (e.g. `MultiSelect.tsx`). No inline helper components inside another component's file — extract them.

### 🔄 Refactoring Guidelines
- **Continuous improvement**: Refactor as you work, not as a separate task
- **Safe refactoring**: Always run tests before and after refactoring
- **Incremental changes**: Make small, safe changes rather than large rewrites
- **Preserve behavior**: Refactoring should not change external behavior
- **Code reviews**: All refactoring should be reviewed for correctness

### ⚰️ Dead Code Management
- **Immediate removal**: Delete unused code immediately when identified
- **Historical preservation**: Move significant dead code to `.attic/` directory with context
- **Documentation**: Include comments explaining why code was moved to attic
- **Regular cleanup**: Review and clean attic directory periodically
- **No accumulation**: Don't let dead code accumulate in active codebase

## Accessibility (ARIA Labeling)

### 🎯 Interactive Elements
- **All interactive elements** (buttons, links, forms, dialogs) must include appropriate ARIA roles and labels
- **Use ARIA attributes**: Implement aria-label, aria-labelledby, and aria-describedby to provide clear, descriptive information for screen readers
- **Semantic HTML**: Use semantic HTML wherever possible to enhance accessibility

### 📢 Dynamic Content
- **Announce updates**: Ensure all dynamic content updates (modals, alerts, notifications) are announced to assistive technologies using aria-live regions
- **Maintain tab order**: Maintain logical tab order and keyboard navigation for all features
- **Visible focus**: Provide visible focus indicators for all interactive elements

## Internationalization (I18N)

### 🌍 Text and Language Support
- **Externalize text**: All user-facing text must be externalized for translation
- **Multiple languages**: Support multiple languages, including right-to-left (RTL) languages such as Arabic and Hebrew
- **Language selector**: Provide a language selector for users to choose their preferred language

### 🕐 Localization
- **Format localization**: Ensure date, time, number, and currency formats are localized based on user settings
- **UI compatibility**: Test UI layouts for text expansion and RTL compatibility
- **Unicode support**: Use Unicode throughout to support international character sets

## Documentation Preferences

### Writing Style
- **Terse and practical**: Every sentence must convey actionable or necessary information. Remove filler, marketing language, and motivational text.
- **No fluff sections**: Do not include "What is X?", "Why use X?", "Benefits of X", "Key Features", or "Next Steps" sections. Readers already chose the tool — tell them how to use it.
- **No troubleshooting sections**: Do not add generic troubleshooting or "Common Issues" sections to docs pages.
- **Minimal repetition**: State a fact once. Cross-reference instead of restating. If two pages cover overlapping topics, consolidate into one and link.
- **Lead with commands, config, and examples**: Tables, code blocks, CLI commands, and configuration snippets are preferred over prose explanations.
- **Short introductions**: A page introduction should be one or two sentences stating what the page covers, then immediately begin the content.

### Diagrams and Visual Documentation
- **Always use Mermaid diagrams** instead of ASCII art for workflow diagrams, architecture diagrams, and flowcharts
- Use appropriate Mermaid diagram types:
  - `graph TB` or `graph LR` for workflow architectures 
  - `flowchart TD` for process flows
  - `sequenceDiagram` for API interactions
  - `gitgraph` for branch/release strategies
- Include styling with `classDef` for better visual hierarchy

### Documentation Standards
- Keep documentation DRY — reference other docs instead of duplicating content
- Use clear cross-references between related documentation files
- Update the main architecture document when workflow structure changes

### Database Schema Documentation
- **Keep it current**: When adding or modifying Sequelize models, update `mie-opensource-landing/docs/developers/database-schema.md`
- **Update the ER diagram**: Add new entities and relationships to the Mermaid diagram
- **Document all fields**: Include field names, types, constraints, and purpose
- **Document relationships**: Specify all foreign keys and associations (hasMany, belongsTo, etc.)
- **Explain patterns**: If using special patterns (STI, polymorphism, etc.), document the reasoning

## Working with GitHub Actions Workflows

### Development Philosophy
- **Script-first approach**: All workflows should call scripts that can be run locally
- **Local development parity**: Developers should be able to run the exact same commands locally as CI runs
- **Simple workflows**: GitHub Actions should be thin wrappers around scripts, not contain complex logic
- **Easy debugging**: When CI fails, developers can reproduce the issue locally by running the same script

## Deliberate Decisions

These are on purpose. Don't reverse them, or add code that works around them, without the maintainers agreeing first.

### 🔐 No OAuth Dynamic Client Registration
- **Not supported, on purpose**: the Manager's OAuth server (`create-a-container/resources/oauth`) has no dynamic client registration (RFC 7591, `POST /oauth/register`). Don't add it back, even if a client asks for it.
- **Client ID Metadata Documents instead**: interactive clients, third-party and our own (`mieweb login`), identify themselves with a `client_id` that is an https URL to a JSON document ([draft-ietf-oauth-client-id-metadata-document](https://datatracker.ietf.org/doc/draft-ietf-oauth-client-id-metadata-document/)). The only other clients are pre-registered: owned clients users create on the API keys page, and metadata documents an admin puts in `/etc/opensource-server/oauth-metadata.d`.
- **Why**: the [MCP authorization spec (2026-07-28)](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration) deprecates dynamic client registration ([PR #2858](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/2858)): "New implementations should use Client ID Metadata Documents instead." RFC 7591 §5 itself says registered metadata is self-asserted, while a metadata document ties a client's name to the domain that serves it. Open registration also needs guardrails (rate limits, policy checks, sweeping unused clients) that become dead code as clients move on.
- **Accuracy**: the deprecation is MCP's. No IETF RFC deprecates RFC 7591; don't claim one does.
- **If a client only supports dynamic registration**: ask its maintainers to add Client ID Metadata Document support. Details in `mie-opensource-landing/docs/developers/oauth.md`.

## Quick Reference

### Code Quality Checklist
- [ ] **DRY**: No code duplication - extracted reusable functions?
- [ ] **KISS**: Simplest solution that works?
- [ ] **Naming**: Self-documenting function/variable names?
- [ ] **Size**: Functions small and focused?
- [ ] **Dead Code**: Removed or archived appropriately?
- [ ] **Accessibility**: ARIA labels and semantic HTML implemented?
- [ ] **I18N**: User-facing text externalized for translation?

### Before Committing
1. Run tests: `npm test`
2. Check for unused code: Review imports and functions
3. Verify DRY: Look for duplicated logic
4. Simplify: Can any function be made simpler?
5. Archive/Delete: Handle any dead code appropriately
6. Accessibility: Check ARIA labels and keyboard navigation
7. I18N: Verify text externalization and RTL compatibility
