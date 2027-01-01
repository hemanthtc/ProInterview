// Automated content coverage, depth, assembly, and PDF integrity validator.
// Subject-independent: compares generated text against the approved chapter blueprint.

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "from", "into", "that", "this", "these", "those",
  "are", "was", "were", "have", "has", "had", "not", "but", "you", "your",
  "its", "how", "why", "what", "when", "where", "which", "who", "using", "used",
  "use", "overview", "introduction", "basics", "basic", "advanced", "fundamentals",
  "principles", "concepts", "guide", "chapter", "section", "module", "part", "vs",
  "versus", "understanding", "working", "real", "world", "common", "key", "core",
]);

export function countWords(text) {
  if (typeof text !== "string" || !text.trim()) return 0;
  return text.trim().split(/\s+/).length;
}

function significantTokens(phrase) {
  return String(phrase || "")
    .toLowerCase()
    .replace(/[^a-z0-9+#._-]+/g, " ")
    .split(/\s+/)
    .filter((tok) => tok.length >= 2 && !STOP_WORDS.has(tok));
}

function topicCovered(requiredTopic, lowerText, tokenSet) {
  const clean = String(requiredTopic || "").trim().toLowerCase();
  if (!clean) return true;
  if (lowerText.includes(clean)) return true;
  const tokens = significantTokens(clean);
  if (!tokens.length) return true;
  const matched = tokens.filter(
    (t) =>
      tokenSet.has(t) ||
      lowerText.includes(t) ||
      (t.length >= 5 && lowerText.includes(t.slice(0, t.length - 1))),
  );
  // Require at least 60% of significant terms (or all terms for 1-2 word topics).
  const needed = tokens.length <= 2 ? tokens.length : Math.ceil(tokens.length * 0.6);
  return matched.length >= needed;
}

function countExamples(content, guide) {
  if (guide?.approach === "programming") {
    const fences = content.match(/```[a-z0-9+#.-]*[^\n]*\n[\s\S]*?```/gi) || [];
    return fences.filter((block) => !/^```(?:text|ascii|diagram|mermaid)/i.test(block)).length;
  }
  const cueMatches =
    content.match(
      /(?:^|\n)(?:#{2,4}\s*.*?\b(?:example|case\s+study|worked|illustration|scenario|sample|walkthrough)\b|\*\*(?:example|case\s+study|scenario)[^*]*\*\*)/gi,
    ) || [];
  return Math.max(cueMatches.length, /<!--\s*example\s*-->/i.test(content) ? 1 : 0);
}

function countDuplicateParagraphs(content) {
  const seen = new Set();
  let duplicates = 0;
  const blocks = content
    .replace(/```[\s\S]*?```/g, "")
    .split(/\n\s*\n/)
    .map((b) => b.replace(/\s+/g, " ").trim().toLowerCase())
    .filter((b) => b.length >= 120 && !/^#{1,6}\s/.test(b));
  for (const b of blocks) {
    if (seen.has(b)) duplicates++;
    else seen.add(b);
  }
  return duplicates;
}

function looksAbruptEnding(content) {
  const trimmed = String(content || "").trim();
  if (!trimmed) return true;
  if (trimmed.split(/^\s*```/gm).length % 2 === 0) return true;
  // Strip trailing sources section before checking ending punctuation.
  const withoutSources = trimmed
    .replace(/\n###\s+Web sources returned for this chapter[\s\S]*$/i, "")
    .trim();
  if (/[:;,]$/.test(withoutSources)) return true;
  if (/\b(?:and|or|the|with|to|of|in|for|such as|including)$/i.test(withoutSources))
    return true;
  return false;
}

export function validateChapterCoverage(chapterTitle, content, guide, modeConfig) {
  const text = String(content || "");
  const lowerText = text.toLowerCase();
  const tokenSet = new Set(significantTokens(text));
  const required = Array.isArray(guide?.topics) ? guide.topics.filter(Boolean) : [];
  const missingTopics = required.filter(
    (topic) => !topicCovered(topic, lowerText, tokenSet),
  );
  const words = countWords(text);
  const examples = countExamples(text, guide);
  const duplicateParagraphs = countDuplicateParagraphs(text);
  const abruptEnding = looksAbruptEnding(text);
  const minWords = modeConfig?.validationMinWords ?? 250;
  const minExamples = modeConfig?.exampleCount?.min ?? 1;
  const hasPlaceholder = text.includes("%%%");
  const unclosedFence = text.split(/^\s*```/gm).length % 2 === 0;
  const needsSourceCheck =
    guide?.search === true &&
    !/###\s+Web sources returned for this chapter/i.test(text);

  let depthCheck = "sufficient";
  if (duplicateParagraphs >= 2) depthCheck = "excessive_repetition";
  else if (words < minWords) depthCheck = "insufficient";

  const issues = [];
  if (missingTopics.length) issues.push("missing_topics");
  if (depthCheck !== "sufficient") issues.push(depthCheck);
  if (examples < minExamples && guide?.approach === "programming")
    issues.push("insufficient_examples");
  if (abruptEnding || unclosedFence) issues.push("abrupt_ending");
  if (hasPlaceholder) issues.push("placeholder_corruption");
  if (needsSourceCheck) issues.push("missing_sources");

  return {
    chapter: chapterTitle,
    required_topics: required.length,
    covered_topics: required.length - missingTopics.length,
    missing_topics: missingTopics,
    word_count: words,
    target_words: [
      modeConfig?.targetWords?.min ?? 250,
      modeConfig?.targetWords?.max ?? 1000,
    ],
    example_count: examples,
    abrupt_ending: abruptEnding,
    duplicate_paragraphs: duplicateParagraphs,
    depth_check: depthCheck,
    issues,
    status: issues.length === 0 ? "passed" : "needs_revision",
  };
}

export function buildRevisionPrompt(topic, chapterField, validation, modeConfig) {
  const missing = validation.missing_topics.length
    ? "Missing required subtopics to add with full explanations and examples:\n" +
      validation.missing_topics.map((t) => "- " + t).join("\n")
    : "";
  const depth =
    validation.depth_check === "insufficient"
      ? `Current chapter is ${validation.word_count} words, below the ${modeConfig.name} mode depth target (${modeConfig.targetWords.min}-${modeConfig.targetWords.max} words). Expand explanations, technical depth, edge cases, and practical examples.`
      : "";
  const ending = validation.abrupt_ending
    ? "Complete any unfinished thought, code block, or concluding recap."
    : "";
  const examples =
    validation.issues.includes("insufficient_examples")
      ? `Add clear, complete fenced example(s) to reach at least ${modeConfig.exampleCount.min} example(s).`
      : "";
  return [
    `Targeted revision for chapter "${chapterField.label}" in the guide "${topic}" (${modeConfig.name} mode).`,
    "Write ONLY the NEW supplemental Markdown subsections to append cleanly to the existing chapter.",
    "Do NOT repeat paragraphs or headings that already exist. Do NOT include HTML markers.",
    missing,
    depth,
    examples,
    ending,
    modeConfig.includeBestPractices
      ? "Include concrete best practices and common pitfalls where relevant."
      : "",
    modeConfig.exerciseCount > 0 && validation.depth_check === "insufficient"
      ? "Include concise practice check(s) with reasoned answer(s) if absent."
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function validateDocumentAssembly(sections, expectedFields) {
  const active = (expectedFields || []).filter((f) => f.isActive !== false);
  const issues = [];
  const seen = new Set();
  const sectionByKey = new Map();
  for (const s of sections || []) {
    const key = String(s.section || s.title || "").trim().toLowerCase();
    if (!key || !String(s.content || "").trim()) {
      issues.push({ type: "empty_chapter", chapter: s.title || s.section || "unknown" });
      continue;
    }
    if (seen.has(key)) {
      issues.push({ type: "duplicate_chapter", chapter: s.title || s.section });
    }
    seen.add(key);
    sectionByKey.set(key, s);
  }
  const missing = [];
  for (const f of active) {
    const k1 = String(f.name || "").trim().toLowerCase();
    const k2 = String(f.label || "").trim().toLowerCase();
    if (!sectionByKey.has(k1) && !sectionByKey.has(k2)) {
      missing.push(f.label || f.name);
      issues.push({ type: "missing_chapter", chapter: f.label || f.name });
    }
  }
  const chapterWordCounts = (sections || []).map((s) => ({
    title: s.title || s.section,
    words: countWords(s.content || ""),
  }));
  const totalWords = chapterWordCounts.reduce((sum, c) => sum + c.words, 0);
  return {
    ok: issues.length === 0,
    expectedChapters: active.length,
    assembledChapters: (sections || []).length,
    missingChapters: missing,
    chapterWordCounts,
    totalWords,
    issues,
  };
}

export function validatePdfExport(sections, renderedStats) {
  const expectedCount = Array.isArray(sections) ? sections.length : 0;
  const expectedWords = (sections || []).reduce(
    (sum, s) => sum + countWords(s.content || ""),
    0,
  );
  const renderedCount = Number(renderedStats?.chaptersRendered) || 0;
  const renderedWords = Number(renderedStats?.wordsRendered) || 0;
  const pages = Number(renderedStats?.pageCount) || 0;
  const issues = [];
  if (renderedCount !== expectedCount) {
    issues.push(
      `PDF chapter mismatch: expected ${expectedCount}, rendered ${renderedCount}.`,
    );
  }
  if (pages < 1) {
    issues.push("PDF contains zero pages.");
  }
  // Allow modest difference for markdown syntax characters stripped during PDF layout.
  if (expectedWords >= 100 && renderedWords < expectedWords * 0.7) {
    issues.push(
      `Possible PDF content loss: source has ${expectedWords} words, rendered ~${renderedWords} words.`,
    );
  }
  return {
    ok: issues.length === 0,
    expectedChapters: expectedCount,
    renderedChapters: renderedCount,
    expectedWords,
    renderedWords,
    pageCount: pages,
    issues,
  };
}
