# Knowledge Document Template Reference

Use this reference when writing a structured knowledge document for a Sylo
library. The template helps readers understand the document and makes its facts
clear when they search for them. Adapt the subject-specific sections to fit
your material; the example is an authoring pattern, not a fixed schema.

## Template

```markdown
# [Specific subject and scope, e.g. "Detective Conan Anime Episode Selections"]

Tags: [subject], [format], [scope]

## Summary

Two to four sentences stating what this document covers, its scope, the key
identifiers it uses (for example, "episode numbers refer to anime broadcast
order"), and the date the information reflects.

## Key Facts

- Label: value
- Label: value

## Glossary

- Abbreviation: full meaning (for example, "Ep #: episode number within the series")

## [Section Name]

One sentence introducing the table or section.

| ID  | Name          | Group   | Air Date   | Notes      |
| --- | ------------- | ------- | ---------- | ---------- |
| 001 | Example entry | Group A | 2000-06-19 | Short note |
| 002 | Another entry | Group A | 2000-07-03 |            |

## [Next Section Name]

One sentence introducing this section.

Paragraph text that names its subject explicitly in every paragraph.

## FAQ

**Question phrased the way a user would ask it?**
Answer in one or two sentences, naming the subject and the source value.
```

## Section reference

### Title

Name the subject and the scope in the top-level heading. Prefer a specific title
over a broad one such as "Episode List". If the document covers only selected
episodes, a particular season, or a particular broadcast order, make that
limitation clear in the title or summary.

### Tags

List a few concise terms that describe the subject, format, and scope. Use
consistent terms for related documents, and include distinctive names or
abbreviations that readers may use when searching.

### Summary

Write two to four sentences that answer these questions:

- What does the document cover?
- What is included or excluded?
- What do its identifiers mean?
- When was the information checked or current?

State the relevant ordering system explicitly. For example, say whether episode
numbers use anime broadcast order, manga chapter order, or another numbering
system. Give an "as of" date when the information can change.

### Key Facts

Use one bullet per fact and put a clear label before each value. Include details
that help interpret the rest of the document, such as the numbering system,
date range, or selection criteria. Keep exact values and units together
(`Duration: 42 minutes` rather than `Duration: 42`).

### Glossary

Define abbreviations and terms that may be unfamiliar or ambiguous. Write each
entry as `Term: meaning`, and make the meaning specific to this document. For
example, define whether `Ep #` means a number within the full series or within a
particular season.

### Topic sections and tables

Use descriptive section headings, such as `## Selected Episodes` or
`## Broadcast Schedule`, instead of generic labels such as `## Section 1`.
Introduce each table with a short sentence explaining what its rows represent.

Use a table when the information consists of records with the same fields:

- Give every column a clear heading, including the identifier and the meaning
  of dates or categories.
- Keep one record per row and place each value under the matching heading.
- Use a consistent date format. `YYYY-MM-DD` (for example, `2000-06-19`) avoids
  ambiguity between month-first and day-first formats.
- Explain the identifier scheme and ordering in the summary or nearby text.
- Leave a cell empty only when the value is genuinely absent; use an explicit
  value such as `Unknown` when the source does not establish it.

For tables that exceed one subject or category, state the group or category in
each row rather than relying on visual position or surrounding paragraphs.

### Prose sections

Start each section with a sentence that names its subject and explains what
follows. Name the subject explicitly in every paragraph so that a paragraph
still makes sense when read on its own. Avoid relying on vague references such
as "it", "they", or "the list" when the subject could be unclear.

### FAQ

Write questions the way a reader is likely to ask them. Keep each answer
self-contained: include the subject, the relevant identifier or source value,
and any necessary qualification. Keep answers to one or two sentences as in the
template. Avoid answers such as "See the table above" that depend on nearby
content.

## Common pitfalls

- **Unclear scope:** A title names a series but does not say which selection or
  period the document covers.
- **Unexplained numbers:** An entry has an ID, but the document does not say
  which numbering system it uses.
- **Ambiguous dates:** A date such as `06/07/2000` could mean June 7 or July 6.
- **Unclear columns:** A header such as `No.` or `Date` does not explain what
  the value identifies or which event the date describes.
- **Context-dependent prose:** A paragraph begins with "It was released then"
  without naming the item or date.
- **Incomplete FAQ answers:** An answer gives a value but omits the subject or
  identifier the value belongs to.
- **Conflicting terminology:** The same category or identifier is called by
  different names in the title, summary, table, and FAQ.

## Authoring checklist

- [ ] The title names the subject and scope.
- [ ] The summary explains the coverage, identifier system, and information
      date where relevant.
- [ ] Key facts use labeled values and include units where needed.
- [ ] Abbreviations and specialized terms are defined.
- [ ] Table headers are specific, and each row contains one complete record.
- [ ] Dates and identifiers use a consistent, explained format.
- [ ] Every prose paragraph names its subject.
- [ ] Each FAQ answer makes sense without relying on nearby paragraphs or rows.
