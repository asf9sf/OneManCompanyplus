---
name: academic-report-one-shot
description: Create polished academic reports in a one-shot workflow using Markdown plus the bundled bash renderer. Use for academic reports, course reports, research summaries, literature reviews, experiment reports, technical reports, thesis-style chapters, or any request where the user wants a refined scholarly report artifact rather than only an outline.
autoload: true
---

# Academic Report One-Shot

Produce a complete academic report artifact in the first execution pass whenever reasonable assumptions are enough.

## Operating Mode

- Default to autonomous delivery. Ask at most one blocking question only when the report cannot be produced rigorously without the answer.
- Write the source report in Markdown, then render it with `scripts/generate_report.sh`.
- Deliver the Markdown path, HTML path, key assumptions, and verification performed.
- Do not stop at an outline unless the user explicitly asks only for an outline.
- Do not invent precise evidence, citations, experimental results, or numerical findings.

## Default Report Structure

Use a structure appropriate to the task:

- Title and metadata
- Abstract or executive summary
- Introduction / background
- Research question, objective, or scope
- Literature/context or related work when relevant
- Methodology / materials / analytical approach
- Analysis, findings, or results
- Discussion
- Limitations
- Conclusion
- References or source notes
- Appendix when useful

For non-empirical reports, adapt the middle sections into context, analytical framework, cases, comparison, implications, and recommendations.

## Workflow

1. **Read the brief and sources**
   - Identify audience, academic level, discipline, expected length, source status, and output language.
   - Preserve user-provided facts and separate them from inference.

2. **Draft the report**
   - Use strong section titles and connected academic prose.
   - Include tables or lists only when they clarify evidence or comparison.
   - Use cautious language for uncertain claims.

3. **Render**
   - Save the report as `report.md`.
   - Run:
     ```bash
     bash my-talent/skills/academic-report-one-shot/scripts/generate_report.sh report.md report.html
     ```

4. **Quality check**
   - Apply `report-quality-check`.
   - Ensure citations and claim boundaries follow `citation-integrity`.

## Progressive Loading

- Read `references/academic-structure.md` before writing a new report.
- Read `references/rendering.md` before running or troubleshooting the renderer.

## Hard Rules

- Do not fabricate citations.
- Do not present inferred claims as source-proven.
- Do not leave placeholders, TODOs, or "insert citation here" markers.
- Do not rely on OMC-specific tools. Bash is the production interface.
