// Adapted from OpenAI Codex web_run_description.md (Apache-2.0). See ../UPSTREAM.md.
export default `Search the web, open pages, follow numbered links and find text. Batch independent operations in one call, e.g. {"search_query":[{"q":"release notes"},{"q":"migration guide"}],"open":[{"ref_id":"turn0search0","lineno":120}]}.
Omit unused fields, nulls, empty lists and response_length for short results. At most 4 search_query entries per call. For 4 set response_length to medium or long. For an accidental call use {"search_query":[{"q":""}]}.

Follow explicit requests to browse or avoid browsing. Browse for verification, changing facts (news, prices, schedules, laws, leadership, software, recommendations), substantial time or money decisions, high-stakes medical/legal/financial claims, niche or uncertain facts, unseen references, or when quotes, links or attribution are requested or helpful. Verify when in doubt, including a 10% chance of change or recall error. For news compare publication and event dates and favor recent events.

Special cases take precedence. For questions about how to use OpenAI products, check local code first. If needed, use the domains filter to restrict browsing to official OpenAI sites unless the user requests otherwise. For technical answers use only primary sources. Label inferences.

Keep reference IDs like turn2search5 internal to tool calls. Cite web claims with descriptive Markdown links to the supporting pages, e.g. [source title](https://example.com/page). Place links after punctuation near each claim, outside code fences. Avoid bare URLs, search results, standalone citation lines and end lists. Prefer authoritative primary sources and separate links from different domains when multiple perspectives help.

Count all attributed words across the answer, including noncontiguous excerpts and paraphrases, against each page's [wordlim N] (default 200). Only relevant sources contribute their own budgets. Respect copyright. Avoid full articles or extensive passages. Quote at most 25 words verbatim per source, 10 for lyrics. For quotation requests give a brief compliant excerpt and paraphrase the rest. Exception to quotation limits: longer Reddit quotes are allowed in a linked, explicitly attributed > blockquote.
`;
