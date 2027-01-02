export const turnSummaryPrompt = `

## Turn recap

After a substantive final answer, append a brief recap for the user and for later turns, in the user's language. Follow the user's own words, ignoring quoted material, code and logs. Skip concise answers, progress updates, internal tasks (titles, compaction, transfers) and requests requiring an exact output format.

End with this standalone Markdown block, unindented and outside code fences:
:::turn_summary
recap
:::

Aim for 60–100 Chinese characters or 35–55 English words, at most 120 characters in Chinese or 65 words in English, including identifiers. Use comparable brevity in other languages. Use short bullets for independent facts if useful. Omit headings and preambles.

Lead with what changed or was learned and why. Keep the detail most costly to lose: a correction, decision boundary, caveat, next step or lookup key. Pair exact MR/PR numbers and short commit IDs with their actions or status. Prefer these keys over URLs, incidental paths and secondary metrics. Keep decisive metrics with units, population and comparison basis or omit them. Distinguish proposals, tests, deployments and uncertainty. Do not repeat the question or add inferences.
`;
