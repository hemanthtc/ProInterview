import { send, mode, note, canShrink, ensureActive } from "./requests.mjs";
import { getModeConfig, estimateCostUsd } from "./modes.mjs";
import {
  validateChapterCoverage,
  buildRevisionPrompt,
  validateDocumentAssembly,
  countWords,
} from "./validator.mjs";
import {
  scope,
  plain,
  outlinePrompt,
  repairPrompt,
  completeField,
  getCachedBlueprint,
  setCachedBlueprint,
  links as sources,
  report,
  rows,
} from "./guides.mjs";
export { report, validateChapterCoverage, validateDocumentAssembly };

function check(value) {
  if (typeof value !== "string" || !value.trim())
    throw Error("Incomplete chapter research");
  return value.trim();
}

export function plan(fields, count) {
  if (!Array.isArray(fields) || fields.length !== count)
    throw Error("Incomplete outline. Expected " + count + " sections.");
  const titles = new Set();
  return fields.map((f, index) => {
    const label = plain(f.label).replace(/^\d+[.)-]\s*/, "");
    const key = check(label).toLowerCase();
    if (titles.has(key)) throw Error("Repeated section: " + label);
    titles.add(key);
    const name = "section_" + (index + 1);
    return {
      id: name,
      name,
      label,
      type: "section",
      isActive: true,
      description: plain(f.description),
      rules: plain(f.rules),
      search: f.search === true,
    };
  });
}

function references(urls) {
  return urls.length
    ? "\n\n### Web sources returned for this chapter\n" +
        urls.map((url) => "- " + url).join("\n")
    : "";
}
async function request(
  topic,
  key,
  prompt,
  section = "",
  search = false,
  json = false,
  temperature = 0.25,
  maxOutputTokens,
) {
  const result = await send(key, {
    topic,
    section,
    stage: json ? "guide" : "content",
    search,
    prompt,
    jsonMode: json,
    temperature,
    ...(Number.isFinite(maxOutputTokens) ? { maxOutputTokens } : {}),
  });
  const urls = sources(result.sources);
  if ((search || result.searchRequired) && !urls.length)
    throw Error("Web evidence unavailable. Retry to continue.");
  return {
    text: check(result.text),
    urls,
    usage: result.usage,
    model: result.model,
  };
}

export async function research(
  topic,
  key,
  count,
  parse,
  progress,
  previous = [],
) {
  const cfg = getModeConfig(mode);
  let fields =
    previous.length === count && previous.every((f) => f.origin === topic)
      ? previous.slice()
      : [];
  if (!fields.length) {
    const cached = getCachedBlueprint(key, topic, count, cfg.name);
    if (cached && cached.every((f) => f.guide && !f.dirty)) {
      note(
        "Reusing cached research blueprint (" +
          cached.length +
          " chapters) for " +
          cfg.name +
          " mode.",
      );
      await progress(cached);
      return { fields: cached, researchNotes: report(cached), reusedCache: true };
    }
  }
  if (!fields.length) {
    // One complete guide in the common case. Retry a malformed outline once.
    for (let pass = 0; pass < 2; pass++) {
      const prompt =
        pass === 0
          ? outlinePrompt(topic, count)
          : [
              scope,
              "Plan exactly " +
                count +
                " unique numbered-in-order sections for " +
                JSON.stringify(topic) +
                ". Start within the subject, sequence prerequisites, and keep within the requested scope. Short phrases only. No lessons, actual examples, solutions or code.",
              'Return JSON {"fields":[{"label":"unique title without number","description":"objective","rules":"scope","search":false}]}. Mark changing or source-dependent material with search true.',
            ].join("\n");
      let response;
      try {
        response = await request(topic, key, prompt, "", false, true);
      } catch (error) {
        if (!pass && canShrink(error)) {
          note(
            "The full guide could not finish. Retrying with a shorter outline, then filling only the missing chapters.",
          );
          continue;
        }
        throw error;
      }
      const { text, urls } = response;
      try {
        const raw = parse(text)?.fields;
        fields = plan(raw, count).map((f, i) => {
          const entry = { ...f, origin: topic };
          try {
            return completeField(entry, raw[i], urls);
          } catch (fieldError) {
            note(
              "Chapter " +
                (i + 1) +
                " (" +
                entry.label +
                ") needs follow-up research: " +
                (fieldError instanceof Error
                  ? fieldError.message
                  : "incomplete guide"),
            );
            return entry;
          }
        });
        break;
      } catch (error) {
        if (pass) throw error;
        note(
          "Full guide response could not be parsed (" +
            (error instanceof Error ? error.message : "invalid response") +
            "). Retrying with a shorter outline, then filling each chapter.",
        );
      }
    }
  }
  const pendingField = (f) => f.isActive !== false && !f.guide;
  const hint = fields.find(pendingField)?.retryPlan;
  const maximum = cfg.researchBatchSize;
  let size =
    Number.isInteger(hint?.size) && hint.size > 0
      ? Math.min(maximum, hint.size)
      : maximum;
  let singleRetry = hint?.compact === true;
  const failures = new Map();
  fields = fields.map((f) => {
    if (f.guide) return f;
    const entry = { ...f, notes: "" };
    delete entry.retryPlan;
    return entry;
  });
  // Snapshot the next reduced batch so a restored draft polls the same job.
  const checkpoint = async () => {
    const copy = fields.slice();
    const next = copy.findIndex(pendingField);
    if (next >= 0 && (size !== maximum || singleRetry))
      copy[next] = { ...copy[next], retryPlan: { size, compact: singleRetry } };
    await progress(copy);
  };
  await checkpoint();
  while (fields.some(pendingField)) {
    const pending = fields.filter(pendingField);
    const batch = pending
      .filter((f) => f.search === pending[0].search)
      .slice(0, pending[0].search ? Math.min(size, 3) : size);
    const section = batch.map((f) => f.label + " " + f.description).join("\n");
    const prompt =
      (singleRetry
        ? "Use short phrases. Keep all required guide fields.\n"
        : "") + repairPrompt(topic, batch);
    let result;
    let unverifiedFallback = false;
    try {
      result = await send(key, {
        topic,
        section,
        stage: "research",
        prompt,
        search: batch[0].search,
        jsonMode: true,
        temperature: 0.25,
      });
    } catch (error) {
      if (
        batch[0].search &&
        (error?.status === 429 || error?.status === 424)
      ) {
        note(
          "Live web search returned HTTP " +
            error.status +
            " on this API key. Retrying without web search — affected chapters will be marked unverified.",
        );
        unverifiedFallback = true;
        result = await send(key, {
          topic,
          section,
          stage: "research",
          prompt,
          search: false,
          jsonMode: true,
          temperature: 0.25,
        });
      } else if (canShrink(error) && (batch.length > 1 || !singleRetry)) {
        size = Math.ceil(batch.length / 2);
        singleRetry = batch.length === 1;
        await checkpoint();
        note(
          singleRetry
            ? "Retrying this chapter once with a shorter plan."
            : "Reducing the next research batch to " +
                size +
                (size === 1 ? " chapter." : " chapters.") +
                " Completed plans are saved.",
        );
        continue;
      } else {
        throw error;
      }
    }
    singleRetry = false;
    const urls = sources(result.sources);
    if (
      !unverifiedFallback &&
      (batch[0].search || result.searchRequired) &&
      !urls.length
    )
      throw Error("Web evidence unavailable. Resume to retry.");
    let items;
    try {
      items = parse(result.text)?.sections;
    } catch {}
    let missing = false;
    for (const f of batch) {
      const matches = Array.isArray(items)
        ? items.filter((x) => x?.id === f.id)
        : [];
      try {
        if (matches.length !== 1) throw Error("Missing or duplicated guide");
        fields[fields.indexOf(f)] = completeField(
          f,
          matches[0],
          urls,
          unverifiedFallback,
        );
      } catch {
        if (!unverifiedFallback && matches[0]?.search)
          fields[fields.indexOf(f)] = { ...f, search: true };
        failures.set(f.id, (failures.get(f.id) || 0) + 1);
        missing = true;
      }
    }
    if (missing) size = Math.max(1, Math.floor(batch.length / 2));
    await checkpoint();
    if (
      batch.some(
        (f) =>
          failures.get(f.id) >= 3 && !fields.find((x) => x.id === f.id).guide,
      )
    )
      throw Error("Incomplete research. Resume to retry missing sections.");
  }
  if (fields.length && !fields.some(pendingField)) {
    setCachedBlueprint(key, topic, count, fields, cfg.name);
  }
  return { fields, researchNotes: report(fields), reusedCache: false };
}

export function validate(text) {
  const body = check(text);
  checkArithmetic(body);
  if (
    body.length < 250 ||
    body.split(/^\s*```/gm).length % 2 === 0 ||
    body.includes("%%%")
  )
    throw Error("Short or malformed chapter. Resume to retry.");
  return body;
}

export function validateExample(text, guide) {
  const parts = guide.exam
    ? ["example", "steps", "result", "practice", "answer"]
    : ["example", "steps", "result"];
  const sections = text.split(
    /<!--\s*(example|steps|result|practice|answer)\s*-->/,
  );
  for (const [i, name] of parts.entries()) {
    if (sections[2 * i + 1] !== name || !sections[2 * i + 2]?.trim())
      throw Error("Missing example component: " + name);
  }
  if (
    guide.approach === "programming" &&
    !/```[a-z0-9+#.-]+[^\n]*\n[\s\S]*?\S[\s\S]*?\n\s*```/i.test(sections[2])
  )
    throw Error("Expected a complete fenced programming example.");
  return validate(sections.filter((_, i) => i % 2 === 0).join("\n\n"));
}

export async function chapter(
  topic,
  key,
  f,
  prior,
  temp,
  resume = null,
  savePart = async () => {},
) {
  const context = prior.map((p, i) => [
    p.title,
    i >= prior.length - 2 ? p.content.slice(-500) : "",
  ]);
  const guide = f.guide;
  if (!guide)
    throw Error("Complete the research guide before generating this chapter.");
  const cfg = getModeConfig(mode);
  const details = [
    scope,
    "Selected Mode: " + cfg.name + " (" + cfg.costTier + " cost tier)",
    "Subject: " + topic,
    "Chapter plan: " +
      JSON.stringify({
        title: f.label,
        objective: f.description,
        requirements: f.rules,
        ...guide,
      }),
    "Earlier chapter endings for continuity: " + JSON.stringify(context),
  ].join("\n");
  const modeGuidance = [
    "MODE DEPTH REQUIREMENTS (" + cfg.name + "):",
    ...cfg.promptInstructions.map((line) => "- " + line),
    "- Target examples: " + cfg.exampleCount.min + " to " + cfg.exampleCount.max + " meaningful example(s).",
    "- Code/procedure explanation depth: " + cfg.codeExplanationDepth + ".",
    cfg.includeComparisons
      ? "- Include comparison table(s) where concepts or trade-offs contrast."
      : "",
    cfg.includeEdgeCases
      ? "- Explicitly cover edge cases, failure modes, and architectural limitations."
      : "",
    cfg.includeDebugging
      ? "- Include common errors and practical debugging/troubleshooting steps."
      : "",
    cfg.includeBestPractices
      ? "- Include practical best practices."
      : "",
    cfg.exerciseCount > 0
      ? "- Include " + cfg.exerciseCount + " exercise(s)/knowledge check(s)" + (cfg.name === "Detailed" ? " with concise reasoned solutions." : ".")
      : "",
  ]
    .filter(Boolean)
    .join("\n");
  const lesson =
    "Write the full chapter in the user's language as readable Markdown, without repeating the chapter title. Cover EVERY required topic in prerequisite order. Explain what it is, why it matters, how it works and when to use it. Define new terms. Use clear ### headings, accessible diagrams or tables where helpful, and relevant practice. Write math in readable text and put diagrams in fenced text blocks. Preserve all syntax characters. Scale explanations to the learner's level. Never claim execution without evidence. Verify time-sensitive facts with dated primary sources.\n" +
    modeGuidance;
  const application = [
    "Turn the planned example into a full worked illustration, then explain it step by step and interpret the result. Use these invisible markers on separate lines in order immediately before the corresponding content: <!--example-->, <!--steps-->, <!--result-->. After the result include practice and a concise recap. Use valid Markdown tables. Only include source code when directly relevant to the requested task. Verify changing claims with dated primary sources. Omit unsupported specifics and fabricated citations.",
    guide.approach === "programming"
      ? "Between example and steps provide a complete runnable program in a language-tagged fence, prerequisites, correct file names and run commands. Explain the purpose of each meaningful line and new keyword for beginners, trace execution with sample inputs, show expected output and boundary cases. For advanced learners explain trade-offs and pitfalls."
      : guide.approach === "quantitative"
        ? "Define every symbol. Show formulas, substitution, intermediate calculations, units, checks and interpretation. Include all the workings."
        : guide.approach === "analysis"
          ? "Develop the example with relevant evidence and context. Explain the reasoning and distinguish causes, consequences and credible competing interpretations."
          : "Use a relevant practical case, explaining how and why each decision contributes to the outcome.",
    "Include material from other disciplines only when the requested task calls for it.",
    guide.exam
      ? "Use the requested exam scope. Include an original question after <!--practice--> and its answer with reasoning after <!--answer-->. Label generated questions as practice, never as official past questions. Verify any named official syllabus against its issuing body."
      : "",
  ].join("\n");
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  const write = async (instruction) => {
    const result = await request(
      topic,
      key,
      details + "\n" + instruction,
      f.label + " " + f.description,
      f.search || !!f.urls?.length,
      false,
      temp,
      cfg.chapterMaxOutputTokens,
    );
    totalInputTokens += result.usage?.promptTokenCount || 0;
    totalOutputTokens += result.usage?.candidatesTokenCount || 0;
    return result;
  };
  let content, urls;
  let part = resume?.section === f.name ? resume : null;
  for (let attempt = 0; attempt < 2; attempt++) {
    let result;
    const correction = attempt
      ? "\nInclude all required markers, full examples, explanations and results. Correct arithmetic and close all fences."
      : "";
    if (!part) {
      try {
        result = await write(lesson + "\n" + application + correction);
      } catch (error) {
        if (!canShrink(error)) throw error;
        note(
          "Splitting the chapter into an explanation and a worked example. Both parts will be checked before export.",
        );
        const intro = await write(
          lesson +
            "\nWrite only the explanation of the planned concepts. Reserve the worked example, exercises and recap for part two. Use concise paragraphs, no HTML markers.",
        );
        part = {
          section: f.name,
          text: validate(intro.text),
          urls: intro.urls,
        };
        await savePart(part);
        ensureActive();
      }
    }
    if (part) {
      result = await write(
        "Continue in the user's language with just the worked example, walkthrough, practice and recap. The explanation ends with " +
          JSON.stringify(part.text.slice(-650)) +
          "\n" +
          application +
          correction,
      );
    }
    urls = [...new Set([...(part?.urls || []), ...result.urls])];
    try {
      content = validateExample(
        (part ? part.text + "\n\n" : "") + result.text,
        guide,
      );
      break;
    } catch (error) {
      if (attempt) throw error;
    }
  }
  let finalContent = content + references(urls);
  let validation = validateChapterCoverage(f.label, finalContent, guide, cfg);
  let revisions = 0;
  if (
    validation.status === "needs_revision" &&
    cfg.maxRevisionAttempts > 0 &&
    (validation.missing_topics.length > 0 ||
      validation.depth_check === "insufficient" ||
      validation.abrupt_ending)
  ) {
    revisions = 1;
    note(
      "Chapter \"" +
        f.label +
        "\" needs targeted revision (" +
        validation.issues.join(", ") +
        "; " +
        validation.word_count +
        " words). Expanding missing sections only.",
    );
    try {
      const revPrompt = buildRevisionPrompt(topic, f, validation, cfg);
      const revResult = await write(revPrompt);
      const revText = check(revResult.text);
      if (
        revText.length >= 80 &&
        !finalContent.includes(revText.slice(0, 120))
      ) {
        const cleanBody = finalContent
          .replace(/\n\n### Web sources returned for this chapter[\s\S]*$/i, "")
          .trim();
        const mergedUrls = [...new Set([...urls, ...(revResult.urls || [])])];
        finalContent = cleanBody + "\n\n" + revText + references(mergedUrls);
        validation = validateChapterCoverage(
          f.label,
          finalContent,
          guide,
          cfg,
        );
      }
    } catch (revErr) {
      note(
        "Targeted revision skipped for \"" +
          f.label +
          "\": " +
          (revErr instanceof Error ? revErr.message : "error"),
      );
    }
  }
  return [
    {
      section: f.name,
      title: f.label,
      content: finalContent,
      validation,
      metrics: {
        words: countWords(finalContent),
        revisions,
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
        mode: cfg.name,
      },
    },
  ];
}

export function validateRows(records, prior, fields, expected) {
  if (!Array.isArray(records) || records.length !== expected)
    throw Error("Unexpected batch size. Resume to retry.");
  for (const { type, name } of fields) {
    const seen = new Set(
      type === "id" ? prior.map((row) => String(row[name])) : [],
    );
    for (const row of records) {
      if (
        !row ||
        typeof row !== "object" ||
        Array.isArray(row) ||
        !Object.hasOwn(row, name)
      )
        throw Error("Missing field " + name);
      if (Object.keys(row).length !== fields.length)
        throw Error("Unexpected columns in generated data.");
      const value = row[name];
      if (type === "id") {
        if (value == null || !String(value).trim() || seen.has(String(value)))
          throw Error("Missing or duplicate ID in " + name);
        seen.add(String(value));
      }
      if (value == null) continue;
      if (
        (type === "number" && !Number.isFinite(value)) ||
        (type === "boolean" && typeof value !== "boolean") ||
        (type === "date" && !Number.isFinite(Date.parse(value))) ||
        (type === "email" && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value))
      )
        throw Error("Invalid " + type + " in " + name);
    }
  }
}

// Check explicit single-operation decimal equalities only. Ignore code and rounded values.
export function checkArithmetic(text) {
  for (const line of text.replace(/```[\s\S]*?```/g, "").split("\n")) {
    const match = line
      .trim()
      .match(
        /^(-?\d+(?:\.\d+)?)\s*([+*/×÷-])\s*(-?\d+(?:\.\d+)?)\s*=\s*(-?\d+(?:\.\d+)?)$/,
      );
    if (!match) continue;
    const [, left, operator, right, answer] = match;
    const x = Number(left),
      y = Number(right);
    const result = {
      "+": x + y,
      "-": x - y,
      "*": x * y,
      "×": x * y,
      "/": x / y,
      "÷": x / y,
    }[operator];
    if (
      !Number.isFinite(result) ||
      Math.abs(result - Number(answer)) > 1e-10 * Math.max(1, Math.abs(result))
    )
      throw Error("Check arithmetic: " + line);
  }
}

export function refreshSources(fields) {
  return fields.map((f) =>
    f.search || f.urls?.length
      ? {
          ...f,
          guide: undefined,
          search: true,
          notes: "",
          urls: [],
          researchedAt: undefined,
        }
      : f,
  );
}

// Progress is measured from validated records, independent of the last batch
// size. Preserve the partial chapter separately from exportable content.
export async function generate({
  topic,
  key,
  fields,
  document,
  count,
  prior,
  temperature,
  parse,
  cursor,
  save,
  progress,
}) {
  const cfg = getModeConfig(mode);
  const startedAt = Date.now();
  const active = fields.filter((f) => f.isActive !== false);
  const target = document ? active.length : count;
  let size = document
    ? 1
    : Math.min(25, Math.max(1, Number(cursor?.size) || 25));
  let batch =
    cursor?.batch ?? (document ? prior.length : Math.ceil(prior.length / 25));
  let records = prior.slice();
  let part = cursor?.part;
  const checkpoint = async () => {
    ensureActive();
    await save(records, records.length < target ? { size, batch, part } : null);
    ensureActive();
  };
  await checkpoint();
  while (records.length < target) {
    const n = Math.min(target - records.length, size);
    const total = batch + Math.ceil((target - records.length) / size);
    progress(batch + 1, total, n, records.length, target);
    let added;
    if (document) {
      added = await chapter(
        topic,
        key,
        active[records.length],
        records,
        temperature,
        part,
        async (saved) => {
          part = saved;
          await checkpoint();
        },
      );
      part = undefined;
    } else {
      try {
        added = await rows(
          topic,
          key,
          fields,
          n,
          batch,
          total,
          records,
          temperature,
          parse,
        );
      } catch (error) {
        if (!canShrink(error) || n === 1) throw error;
        size = Math.ceil(n / 2);
        note("Reducing the next batch to " + size + " records.");
        await checkpoint();
        continue;
      }
      validateRows(added, records, active, n);
    }
    records = [...records, ...added];
    batch++;
    await checkpoint();
  }
  if (document) {
    const assembly = validateDocumentAssembly(records, active);
    if (!assembly.ok) {
      note(
        "Document assembly check found issues: " +
          assembly.issues.map((x) => x.type + ":" + x.chapter).join(", "),
      );
    }
    const validationFailures = records
      .filter((r) => r.validation?.status === "needs_revision")
      .map((r) => r.validation);
    const totalWords = assembly.totalWords;
    const totalInTokens = records.reduce(
      (sum, r) => sum + (r.metrics?.inputTokens || 0),
      0,
    );
    const totalOutTokens = records.reduce(
      (sum, r) => sum + (r.metrics?.outputTokens || 0),
      0,
    );
    const estCost = estimateCostUsd(
      cfg.name === "Detailed" ? "gemini-flash-latest" : "gemini-flash-lite-latest",
      totalInTokens,
      totalOutTokens,
    );
    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
    note(
      "Summary [" +
        cfg.name +
        " · " +
        cfg.costTier +
        " tier]: " +
        records.length +
        "/" +
        active.length +
        " chapters · " +
        totalWords +
        " words · " +
        validationFailures.length +
        " chapter(s) needing review" +
        (estCost > 0 ? " · est. revision cost $" + estCost : "") +
        " · " +
        elapsedSec +
        "s",
    );
  }
  return records;
}
