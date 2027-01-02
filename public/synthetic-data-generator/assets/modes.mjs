// Centralized mode configuration for Synthetic Data Studio.
// Single source of truth for research effort, depth, token budgets, examples,
// exercises, validation rules, and expected cost tier.
// Topic coverage is intentionally invariant across all three modes.

export const MODE_CONFIGS = Object.freeze({
  Economy: Object.freeze({
    name: "Economy",
    costTier: "low",
    researchEffort: "compact",
    researchBatchSize: 6,
    maxResearchRetries: 1,
    targetWords: Object.freeze({ min: 250, max: 500 }),
    validationMinWords: 180,
    minSubsections: 2,
    exampleCount: Object.freeze({ min: 1, max: 1 }),
    exerciseCount: 0,
    codeExplanationDepth: "concise comments covering key syntax and purpose",
    sourceVerification: "required-only",
    chapterMaxOutputTokens: 2048,
    maxChapterRetries: 1,
    maxRevisionAttempts: 0,
    includeEdgeCases: false,
    includeDebugging: false,
    includeBestPractices: false,
    includeComparisons: false,
    depthSummary:
      "Concise, accurate coverage of every required topic with minimal examples and low token cost.",
    promptInstructions: [
      "Target approximately 250 to 500 words for this chapter (adjust gently for topic complexity).",
      "Use at least 2 focused ### subsections covering EVERY required topic concisely.",
      "Give clear definitions, essential syntax/formulas, and 1 minimal illustrative example.",
      "Avoid repetition, lengthy commentary, or filler.",
    ],
  }),
  Balanced: Object.freeze({
    name: "Balanced",
    costTier: "moderate",
    researchEffort: "standard",
    researchBatchSize: 5,
    maxResearchRetries: 2,
    targetWords: Object.freeze({ min: 600, max: 1000 }),
    validationMinWords: 450,
    minSubsections: 3,
    exampleCount: Object.freeze({ min: 2, max: 3 }),
    exerciseCount: 1,
    codeExplanationDepth: "clear step-by-step explanation of logic, inputs, and outputs",
    sourceVerification: "standard",
    chapterMaxOutputTokens: 4096,
    maxChapterRetries: 2,
    maxRevisionAttempts: 2,
    includeEdgeCases: false,
    includeDebugging: false,
    includeBestPractices: true,
    includeComparisons: true,
    depthSummary:
      "Complete topic coverage with practical explanations, 2-3 examples, common mistakes, and a knowledge check.",
    promptInstructions: [
      "Target approximately 600 to 1,000 words for this chapter (adjust for topic complexity).",
      "Use at least 3 to 4 structured ### subsections covering EVERY required topic clearly.",
      "Include 2 to 3 practical examples, common mistakes, real-world usage, and helpful comparisons or tables.",
      "End with a short knowledge check or exercise and concise recap.",
    ],
  }),
  Detailed: Object.freeze({
    name: "Detailed",
    costTier: "high",
    researchEffort: "thorough",
    researchBatchSize: 3,
    maxResearchRetries: 2,
    targetWords: Object.freeze({ min: 1200, max: 2500 }),
    validationMinWords: 900,
    minSubsections: 5,
    exampleCount: Object.freeze({ min: 3, max: 5 }),
    exerciseCount: 2,
    codeExplanationDepth:
      "line-by-line walkthrough covering internals, edge cases, complexity, trade-offs, and debugging",
    sourceVerification: "strict",
    chapterMaxOutputTokens: 8192,
    maxChapterRetries: 2,
    maxRevisionAttempts: 2,
    includeEdgeCases: true,
    includeDebugging: true,
    includeBestPractices: true,
    includeComparisons: true,
    depthSummary:
      "Comprehensive, deep mastery guide with 3-5 examples, internals, edge cases, debugging, best practices, and exercises with solutions.",
    promptInstructions: [
      "Target approximately 1,200 to 2,500+ words for substantial chapters (never use filler or repeated paragraphs).",
      "Divide into at least 5 to 6 rich ### subsections covering EVERY required topic from fundamentals to advanced internals.",
      "Explain both HOW and WHY mechanisms work under the hood.",
      "Include 3 to 5 meaningful examples, edge cases, limitations, practical implementation, real-world use cases, and comparison tables or ASCII diagrams where useful.",
      "Include common errors with debugging guidance, production best practices, and 2 exercises or interview questions with reasoned solutions.",
    ],
  }),
});

export function getModeConfig(mode) {
  return MODE_CONFIGS[mode] || MODE_CONFIGS.Balanced;
}

// Rough relative cost estimate for observability (USD per 1M tokens blended approximation).
// Does not represent exact billing across changing provider tiers.
export function estimateCostUsd(model, inputTokens, outputTokens) {
  const isLite = /lite/i.test(String(model || ""));
  const inRate = isLite ? 0.1 : 0.3;
  const outRate = isLite ? 0.4 : 2.5;
  const cost =
    (Math.max(0, Number(inputTokens) || 0) / 1_000_000) * inRate +
    (Math.max(0, Number(outputTokens) || 0) / 1_000_000) * outRate;
  return Number(cost.toFixed(6));
}
