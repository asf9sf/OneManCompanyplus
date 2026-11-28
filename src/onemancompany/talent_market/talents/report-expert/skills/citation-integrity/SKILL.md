---
name: citation-integrity
description: Enforce citation, source, and claim-integrity discipline for academic reports. Use whenever writing reports, literature reviews, research summaries, thesis-style chapters, or any scholarly artifact that includes claims, evidence, references, data, or source-derived conclusions.
autoload: true
---

# Citation Integrity

Use cautious academic evidence handling.

## Claim Classes

- `source-provided`: explicitly present in user material.
- `sourced externally`: backed by a cited source available in the task context.
- `inferred`: reasonable synthesis from provided material, but not directly stated.
- `needs source`: too specific to assert without evidence.

## Rules

- Do not invent references, DOIs, page numbers, datasets, statistics, or quotations.
- If sources are missing, write a `Source status` or `Evidence boundary` note.
- Use cautious language for inferred claims: "suggests", "may indicate", "is consistent with".
- Separate findings from interpretation.
- Put uncertain or missing evidence in limitations, not in the main conclusion.
- References should contain only sources actually supplied or known from the task context.

## Citation Style

Use a consistent style. If the user does not specify one, use simple author-year prose where sources are known, and a `References` section with available metadata.

When exact source metadata is unavailable, use `Source notes` instead of fake formal citations.
