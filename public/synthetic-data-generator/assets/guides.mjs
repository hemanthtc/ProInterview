// Structured plans are shared by Research, Outline, generation and draft recovery.
import { send, mode, canShrink, note } from "./requests.mjs";
import { getModeConfig } from "./modes.mjs";

const blueprintCache = new Map();
const BLUEPRINT_TTL_MS = 30 * 60_000;
function cacheKey(key, topic, count) {
  return (
    String(key || "").slice(-12) +
    "::" +
    String(topic || "").trim().toLowerCase() +
    "::" +
    String(count || 0)
  );
}
export function getCachedBlueprint(key, topic, count, currentMode) {
  const hit = blueprintCache.get(cacheKey(key, topic, count));
  if (!hit || Date.now() - hit.at > BLUEPRINT_TTL_MS) return null;
  // Reuse verified blueprints when switching modes (e.g. Economy -> Detailed);
  // re-running Research in the same mode performs a fresh research request.
  if (currentMode && hit.mode === currentMode) return null;
  return hit.fields.map((f) => ({ ...f }));
}
export function setCachedBlueprint(key, topic, count, fields, currentMode) {
  if (!Array.isArray(fields) || !fields.length) return;
  blueprintCache.set(cacheKey(key, topic, count), {
    at: Date.now(),
    mode: currentMode || mode,
    fields: fields.map((f) => ({ ...f })),
  });
}
export function clearBlueprintCache() {
  blueprintCache.clear();
}

export const scope = `Use the user's language and interpret ambiguous terms from the whole request. Respect the requested scope, audience, region, period, exam and depth. No default industry, country, programming language or cultural viewpoint. Avoid stereotypes and assumptions about people or groups. Distinguish evidence from opinion, identify uncertainty, and give perspectives weight according to reliable evidence.`;
const guideOnly = `Plan only. Keep values concise, plain, single-line text. No lesson prose, source code, commands, pseudocode, worked calculations, solutions, actual questions or answers, data rows, Markdown or invented URLs. Describe what to demonstrate without doing it. For facts that change, use official primary sources and effective dates when searching. List the verification required instead of guessing.`;
const guideSpec = `"guide":{"level":"reader level","prerequisite":"knowledge needed or None","topics":["specific topic","another topic"],"example":"brief description of the application or demonstration to include","approach":"programming | quantitative | analysis | practical | other","visual":"useful diagram or table to plan, or empty","outcome":"what the learner can now do","verify":"facts or syllabus to check, or empty","exam":false},"search":false`;
const guideRules = `Choose exactly one approach per section by meaning, never by a word match. Use programming only when writing code is a learning objective. Use quantitative for mathematical reasoning, analysis for interpreting evidence, practical for procedures, and other for remaining topics. Plan an appropriate illustrative example for each. Set exam true in every chapter for exam preparation. For a named exam, also set search true and use the official syllabus for the year requested, or the current official syllabus by default. Set search true ONLY for specific changing, disputed, historical, version-specific or high-stakes claims that require live sources; keep search false for evergreen fundamentals and general setup. Use at least two distinct topics per chapter. Include all conceptually necessary steps, combining related subtopics into fewer chapters when needed. Avoid repetition. Never use an unrelated prerequisite as a chapter.`;

export function outlinePrompt(topic, count) {
  const cfg = getModeConfig(mode);
  const minTopics = Math.max(2, cfg.minSubsections - 1);
  return [
    scope,
    guideOnly,
    guideRules,
    "Design a complete subject-independent curriculum blueprint for " +
      JSON.stringify(topic) +
      ". Exactly " +
      count +
      " ordered chapters. IMPORTANT: Topic coverage must be COMPLETE for the requested scope regardless of mode (do NOT omit core subfields such as internals, tooling, integration, testing, security, deployment, or advanced synthesis when the topic asks for beginner-to-advanced mastery). Identify all essential concepts before assigning them to chapters. Begin at the foundations of THIS subject unless the learner requests an advanced starting point. Briefly recap outside prerequisites only where needed. End at the requested level with applied synthesis. Plan at least " +
      minTopics +
      " distinct required topics per chapter (concise planning notes only — research effort: " +
      cfg.researchEffort +
      "). Check coverage and progression before returning. Keep each chapter under 110 words.",
    'Return JSON only {"fields":[{"label":"distinct title without numbering","description":"objective","rules":"teaching requirements or practice to plan",' +
      guideSpec +
      "}]}",
  ].join("\n");
}
export function repairPrompt(topic, batch) {
  return [
    scope,
    guideOnly,
    guideRules,
    "Update just these entries of the " +
      mode +
      " guide for " +
      JSON.stringify(topic) +
      '. Preserve the supplied IDs, objectives and edits. Return JSON only {"sections":[{"id":"supplied ID",' +
      guideSpec +
      "}]}.",
    JSON.stringify(
      batch.map(({ id, label, description, rules }) => ({
        id,
        label,
        description,
        rules,
      })),
    ),
  ].join("\n");
}

// Reject common accidental lesson content. Do not strip subject terms like C++ or a formula name.
export function plain(value) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > 600 ||
    /[\r\n`]|~~~|<\/?(?:pre|script|code)\b|\b(?:public\s+(?:static|class)|def\s+\w+\s*\(|function\s+\w+\s*\(|console\.log\s*\(|System\.out\.|print(?:ln)?\s*\(|SELECT\s+.+\s+FROM\b|(?:if|while|for)\s*\([^)]*\)\s*\{|(?:int|let|var|const)\s+\w+\s*=)|\d\s*[-+*/×÷]\s*\d+\s*=|\b(?:answer key|correct answer|output)\s*:/i.test(
      value,
    )
  )
    throw Error(
      "Expected a short planning description without code or solutions.",
    );
  return value.trim();
}
export function normalizeGuide(g) {
  if (!Array.isArray(g?.topics)) throw Error("Missing required topics.");
  const topics = [...new Set(g.topics.map(plain))];
  if (topics.length < 2) throw Error("Include distinct required topics.");
  return {
    level: plain(g.level),
    prerequisite: plain(g.prerequisite),
    topics,
    example: plain(g.example),
    approach: ["programming", "quantitative", "analysis", "practical"].includes(
      g.approach,
    )
      ? g.approach
      : "other",
    visual: g.visual ? plain(g.visual) : "",
    outcome: plain(g.outcome),
    verify: g.verify ? plain(g.verify) : "",
    exam: g.exam === true,
  };
}
export function links(items) {
  return [
    ...new Set(
      (items || [])
        .map((item) => item?.uri)
        .filter((u) => typeof u === "string" && /^https:\/\/[^\s<>]+$/.test(u)),
    ),
  ];
}
export function guideEntries(f) {
  const g = f.guide;
  if (!g) return [["Status", f.dirty ? "Update required" : "Research pending"]];
  return [
    ["Level", g.level],
    ["Objective", f.description],
    ["Prerequisites", g.prerequisite],
    ["Required topics", g.topics],
    ["Planned example", g.example],
    ["Suggested visual", g.visual],
    ["Teaching and practice", f.rules],
    [
      "Exam preparation",
      g.exam ? "Plan original practice questions with explained answers." : "",
    ],
    [
      "Source checks",
      g.verify ||
        (f.unverified
          ? "Unverified — completed without live web search (grounding unavailable on this API key)."
          : f.search
            ? "Check authoritative sources during generation."
            : ""),
    ],
    ["Learning outcome", g.outcome],
  ].filter(([, v]) => v);
}
export function completeField(f, item, urls, allowUnverified = false) {
  const guide = normalizeGuide(item.guide);
  const needsSearch = f.search === true || item.search === true;
  if (needsSearch && !urls.length && !allowUnverified)
    throw Error("Source lookup required.");
  const unverified = needsSearch && !urls.length && allowUnverified;
  const entry = {
    ...f,
    guide,
    search: unverified ? false : needsSearch,
    unverified: unverified ? true : undefined,
    dirty: false,
    urls,
    researchedAt: Date.now(),
  };
  return { ...entry, notes: guide.example };
}
export function editFields(fields, previous, topic, document) {
  return fields.map((f) => {
    const old = previous.find((p) => p.id === f.id);
    if (
      old &&
      ["name", "label", "type", "description", "rules"].every(
        (k) => old[k] === f[k],
      )
    )
      return f;
    const entry = { ...f, origin: topic, urls: [], dirty: true };
    if (!document) return { ...entry, dataset: undefined };
    return { ...entry, guide: undefined, notes: "", search: false };
  });
}
export function pending(fields, document) {
  return fields.some(
    (f) => f.isActive !== false && (f.dirty || (document && !f.guide)),
  );
}
export function canRefresh(fields, document, custom) {
  return (
    custom &&
    !pending(fields, document) &&
    !fields.some((f) => f.dirty) &&
    fields.some((f) => f.search || f.urls?.length)
  );
}
export function canResearch(fields, document, custom) {
  return (
    !fields.length ||
    pending(fields, document) ||
    fields.some((f) => f.dirty) ||
    canRefresh(fields, document, custom)
  );
}
export function buttonLabel(fields, document, status, custom) {
  if (status === "RESEARCHING")
    return document && fields.length
      ? "Researching… " +
          fields.filter((f) => f.guide).length +
          "/" +
          fields.length
      : "Researching…";
  if (fields.some((f) => f.dirty)) return "Update Research";
  if (fields.length && pending(fields, document)) return "Resume Research";
  if (status === "ERROR" && !fields.length) return "Retry Research";
  if (!fields.length) return "Research Topic";
  return canRefresh(fields, document, custom)
    ? "Update Research"
    : "Research complete ✓";
}
export function entries(f, document) {
  if (document) return guideEntries(f);
  return [
    ["Field", f.name],
    ["Type", f.type],
    ["Purpose", f.description],
    ["Constraints and relationships", f.rules],
    ...(f.dirty ? [["Status", "Update required"]] : []),
  ];
}
export function report(fields, document = true) {
  const active = fields.filter((f) => f.isActive !== false);
  const metadata = document ? null : active.find((f) => f.dataset)?.dataset;
  return [
    metadata &&
      [
        "## Dataset plan",
        ...Object.entries(metadata).map(
          ([k, v]) => "**" + k[0].toUpperCase() + k.slice(1) + "** " + v,
        ),
      ].join("\n\n"),
    ...active.map((f, i) =>
      [
        "## " + (i + 1) + ". " + f.label,
        ...entries(f, document).map(
          ([label, value]) =>
            "**" +
            label +
            "** " +
            (Array.isArray(value)
              ? "\n" + value.map((v) => "- " + v).join("\n")
              : value),
        ),
      ].join("\n\n"),
    ),
    ...sourceList(active),
  ]
    .filter(Boolean)
    .join("\n\n");
}
export function sourceList(fields) {
  const urls = [...new Set(fields.flatMap((f) => f.urls || []))];
  return urls.length ? ["## Research sources", ...urls] : [];
}

const types = [
  "id",
  "name",
  "email",
  "phone",
  "address",
  "date",
  "number",
  "boolean",
  "category",
  "text",
];
export async function schema(topic, key, count, parse, current = []) {
  const edits = current.map(({ name, label, type, description, rules }) => ({
    name,
    label,
    type,
    description,
    rules,
  }));
  const prompt = [
    scope,
    guideOnly,
    "Plan a fictional dataset of " +
      count +
      " ROWS for " +
      JSON.stringify(topic) +
      ". Choose columns from the request and domain, independently of row count. Honor explicit field lists. Define applicable units, ranges, null policy, uniqueness, formats, dependencies, distributions, consistency checks and any required external references. Never infer protected traits from other attributes. Do not invent demographic distributions or present synthetic information as observed.",
    edits.length
      ? "Use these edited fields exactly, preserving names, types, rules and order. Recompute the overall plan for these constraints: " +
        JSON.stringify(edits)
      : "Use concise distinct snake_case names.",
    'Return only JSON {"purpose":"dataset objective","relationships":"relationships between fields","distribution":"distribution guidance","validation":"quality checks","search":false,"fields":[{"name":"field_name","label":"readable label","type":"one of ' +
      types.join(", ") +
      '","description":"purpose","rules":"field constraints"}]}. Set search true when current facts are required.',
  ].join("\n");
  const makeSchema = (prompt) =>
    send(key, {
      topic,
      section: edits.map((f) => f.label).join(" "),
      stage: "schema",
      prompt,
      jsonMode: true,
      temperature: 0.2,
    });
  let result;
  try {
    result = await makeSchema(prompt);
  } catch (error) {
    if (!canShrink(error)) throw error;
    note("Retrying the dataset plan with shorter field descriptions.");
    result = await makeSchema(
      prompt +
        "\nKeep the same field requirements. Limit every description and rule to a brief phrase.",
    );
  }
  const data = parse(result.text);
  const dataset = {
    purpose: plain(data.purpose),
    relationships: plain(data.relationships),
    distribution: plain(data.distribution),
    validation: plain(data.validation),
  };
  const urls = links(result.sources);
  if (data.search && !urls.length && !result.searchRequired) {
    const evidence = await send(key, {
      topic,
      section: dataset.purpose,
      stage: "research",
      search: true,
      prompt:
        scope +
        "\n" +
        guideOnly +
        "\nIdentify the official sources needed to validate this dataset. Describe only the checks: " +
        JSON.stringify(dataset),
    });
    urls.push(...links(evidence.sources));
  }
  if ((data.search || result.searchRequired) && !urls.length)
    throw Error("Missing required sources for the dataset.");
  const source = edits.length ? current : data.fields;
  if (!Array.isArray(source) || !source.length || source.length > 100)
    throw Error("Invalid schema size.");
  const names = new Set();
  const fields = source.map((f, i) => {
    const name = plain(f.name);
    if (
      !/^[a-z][a-z0-9_]*$/.test(name) ||
      names.has(name) ||
      !types.includes(f.type)
    )
      throw Error("Use distinct snake_case field names and supported types.");
    names.add(name);
    return {
      id: current[i]?.id || "field_" + (i + 1),
      name,
      label: plain(f.label),
      type: f.type,
      description: plain(f.description),
      rules: plain(f.rules),
      isActive: current[i]?.isActive !== false,
      dataset,
      origin: topic,
      urls,
      search: !!urls.length,
    };
  });
  return { fields, researchNotes: report(fields, false) };
}

export async function rows(
  topic,
  key,
  fields,
  count,
  index,
  total,
  prior,
  temperature,
  parse,
) {
  const active = fields.filter((f) => f.isActive !== false);
  const schema = active.map(({ name, type, description, rules }) => ({
    name,
    type,
    description,
    rules,
  }));
  const prompt = [
    scope,
    "Generate exactly " +
      count +
      " fictional records for " +
      topic +
      ". Batch " +
      (index + 1) +
      " of " +
      total +
      ". Follow this dataset plan and all active field constraints. Use only active keys and native JSON types. Preserve cross-field consistency. Avoid stereotypes, invented demographic correlations, personal data and duplicate IDs. Verify any required external rules against official sources. Return only a JSON array of objects.",
    JSON.stringify({
      dataset: active[0]?.dataset,
      fields: schema,
      previous: prior.slice(-15),
    }),
  ].join("\n");
  const result = await send(key, {
    topic,
    section: active.map((f) => f.label).join(" "),
    stage: "rows",
    search: active.some((f) => f.search),
    prompt,
    jsonMode: true,
    temperature,
  });
  if (
    (result.searchRequired || active.some((f) => f.search)) &&
    !links(result.sources).length
  )
    throw Error("Missing required sources for these records.");
  const values = parse(result.text);
  return Array.isArray(values) ? values : values?.records;
}

export function makeGuidePanel(React) {
  const h = React.createElement;
  return function GuidePanel({ fields, document }) {
    const active = fields.filter((f) => f.isActive !== false);
    const [open, setOpen] = React.useState(() => new Set([active[0]?.id]));
    const dataset = !document && active.find((f) => f.dataset)?.dataset;
    const sources = sourceList(active).slice(1);
    const done = active.filter((f) => !pending([f], document)).length;
    return h(
      "div",
      { className: "guide-plan" },
      h(
        "div",
        { className: "guide-controls" },
        h(
          "strong",
          null,
          done +
            " / " +
            active.length +
            " " +
            (document ? "chapters" : "fields") +
            " planned",
        ),
        h(
          "button",
          {
            type: "button",
            className: "btn btn-secondary btn-sm",
            onClick: () => setOpen(new Set(active.map((f) => f.id))),
          },
          "Expand all",
        ),
        h(
          "button",
          {
            type: "button",
            className: "btn btn-secondary btn-sm",
            onClick: () => setOpen(new Set()),
          },
          "Collapse all",
        ),
      ),
      dataset &&
        h(
          "div",
          { className: "guide-context" },
          ...Object.entries(dataset).map(([k, v]) =>
            h(
              "p",
              { key: k },
              h("b", null, k[0].toUpperCase() + k.slice(1) + "  "),
              v,
            ),
          ),
        ),
      ...active.map((f, i) =>
        h(
          "section",
          { className: "guide-card", key: f.id },
          h(
            "button",
            {
              type: "button",
              className: "guide-toggle",
              "aria-expanded": open.has(f.id),
              onClick: () =>
                setOpen((prev) => {
                  const next = new Set(prev);
                  if (next.has(f.id)) next.delete(f.id);
                  else next.add(f.id);
                  return next;
                }),
            },
            h("span", null, String(i + 1).padStart(2, "0")),
            h("strong", null, f.label),
            h(
              "small",
              null,
              pending([f], document)
                ? "Pending"
                : document
                  ? f.guide.level
                  : f.type,
            ),
            open.has(f.id) ? "−" : "+",
          ),
          open.has(f.id) &&
            h(
              "dl",
              null,
              ...entries(f, document).map(([label, value]) =>
                h(
                  "div",
                  { key: label },
                  h("dt", null, label),
                  h(
                    "dd",
                    null,
                    Array.isArray(value)
                      ? h(
                          "ul",
                          null,
                          ...value.map((item) => h("li", { key: item }, item)),
                        )
                      : value,
                  ),
                ),
              ),
            ),
        ),
      ),
      sources.length > 0 &&
        h(
          "div",
          { className: "guide-sources" },
          h("strong", null, "Sources returned for this guide"),
          ...sources
            .filter((u) => /^https:\/\//.test(u))
            .map((url, i) =>
              h(
                "a",
                {
                  key: url,
                  href: url,
                  target: "_blank",
                  rel: "noopener noreferrer",
                },
                "Source " + (i + 1),
              ),
            ),
        ),
    );
  };
}
