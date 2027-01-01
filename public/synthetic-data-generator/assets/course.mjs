import { send, mode } from "./requests.mjs";
const scope = `Resolve ambiguous terms from the complete request, including language, time, region and audience. Stay within the requested subject. Begin at its own foundations unless the user specifies a higher level. Explain outside prerequisites briefly where needed. Sequence concepts before their applications. Progress to advanced synthesis within scope. Respect explicit constraints. Do not assume a software topic, country or viewpoint. Distinguish established facts, credible competing interpretations and uncertainty in proportion to evidence.`;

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
    const label = check(f.label).replace(/^\d+[.)-]\s*/, "");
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
      description: check(f.description),
      rules: check(f.rules),
      search: f.search === true,
    };
  });
}

function sources(items = []) {
  return items
    .map(({ uri }) => uri)
    .filter(
      (url) => typeof url === "string" && /^https:\/\/[^\s<>]+$/.test(url),
    );
}
function references(urls) {
  return urls.length
    ? "\n\n### Web sources returned for this research batch\n" +
        urls.map((url) => "- " + url).join("\n")
    : "";
}
export function report(fields) {
  return fields
    .map(
      (f, i) =>
        "## " +
        (i + 1) +
        ". " +
        f.label +
        "\n\n" +
        f.description +
        "\n\n" +
        f.rules +
        "\n\n" +
        (f.notes || "Research pending") +
        references(f.urls || []),
    )
    .join("\n\n");
}

async function request(
  topic,
  key,
  prompt,
  section = "",
  search = false,
  json = false,
  temperature = 0.25,
) {
  const result = await send(key, {
    topic,
    section,
    stage: json ? "outline" : "content",
    search,
    prompt,
    jsonMode: json,
    temperature,
  });
  const urls = sources(result.sources);
  if ((search || result.searchRequired) && !urls.length)
    throw Error("Web evidence unavailable. Retry to continue.");
  return { text: check(result.text), urls };
}

export async function research(
  topic,
  key,
  count,
  parse,
  progress,
  previous = [],
) {
  let fields =
    previous.length === count && previous.every((f) => f.origin === topic)
      ? previous.slice()
      : [];
  if (!fields.length) {
    const { text } = await request(
      topic,
      key,
      scope +
        "\nDesign exactly " +
        count +
        " distinct sections for " +
        JSON.stringify(topic) +
        '. Compact outline only. Use short titles, one sentence for description and one for rules. Defer explanations, sources and time-sensitive claims to research. Return JSON {"fields":[{"label":"title without number","description":"learning goal and specific subtopics","rules":"planned examples and outcome","search":false}]}. Set search true for changing, disputed, version-specific, precise historical or high-stakes facts.',
      "",
      false,
      true,
    );
    fields = plan(parse(text)?.fields, count).map((f) => ({
      ...f,
      origin: topic,
    }));
  }
  await progress(fields.slice());
  let size = { Economy: 6, Balanced: 5, Detailed: 3 }[mode];
  const failures = new Map();
  while (fields.some((f) => !f.notes)) {
    const pending = fields.filter((f) => !f.notes);
    const batch = pending
      .filter((f) => f.search === pending[0].search)
      .slice(0, pending[0].search ? Math.min(size, 3) : size);
    const section = batch.map((f) => f.label + " " + f.description).join("\n");
    const prompt =
      scope +
      "\nResearch these sections of " +
      topic +
      " using " +
      mode +
      ' depth. For each ID provide a substantive briefing, prerequisite, key findings, worked example and outcome. Use primary sources and effective dates for changing facts. No invented links. Return only JSON {"sections":[{"id":"section_1","notes":"Markdown research briefing"}]}. Include each ID once.\n' +
      JSON.stringify(
        batch.map(({ id, label, description, rules }) => ({
          id,
          label,
          description,
          rules,
        })),
      );
    let result;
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
        batch.length > 1 &&
        ["incomplete", "response_timeout"].includes(error.code)
      ) {
        size = Math.ceil(batch.length / 2);
        continue;
      }
      throw error;
    }
    const urls = sources(result.sources);
    if ((batch[0].search || result.searchRequired) && !urls.length)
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
      const notes = matches[0]?.notes;
      if (
        matches.length !== 1 ||
        typeof notes !== "string" ||
        notes.trim().length < 80
      ) {
        failures.set(f.id, (failures.get(f.id) || 0) + 1);
        missing = true;
        continue;
      }
      fields[fields.indexOf(f)] = {
        ...f,
        notes: notes.trim(),
        urls,
        researchedAt: Date.now(),
      };
    }
    await progress(fields.slice());
    if (
      batch.some(
        (f) =>
          failures.get(f.id) >= 3 && !fields.find((x) => x.id === f.id).notes,
      )
    )
      throw Error("Incomplete research. Resume to retry missing sections.");
    if (missing) size = Math.max(1, Math.floor(batch.length / 2));
  }
  return { fields, researchNotes: report(fields) };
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

export async function chapter(topic, key, f, prior, temp) {
  const context = prior.map((p, i) => [
    p.title,
    i >= prior.length - 2 ? p.content.slice(-500) : "",
  ]);
  const prompt =
    scope +
    " Depth: " +
    mode +
    "\nSubject: " +
    topic +
    "\nCurrent chapter: " +
    JSON.stringify({ ...f, urls: undefined, origin: undefined }) +
    "\nEarlier endings for continuity: " +
    JSON.stringify(context) +
    "\nWrite only this chapter in detailed Markdown. Cover every planned point, define terms before use and explain why each step works. Adapt depth to complexity. Use concrete examples and interpretations. For quantitative material show derivation, units, substitution and an independent check. For programming give runnable examples, consistent paths, commands and expected output. For history separate evidence from interpretation. Choose relevant approaches only. Verify changing facts with primary sources and effective dates. Omit unsupported specifics. No fabricated references. Use ### subheadings, valid Markdown tables, fenced code and fenced text diagrams. End with a concise synthesis. Do not repeat the chapter title.";
  const { text, urls } = await request(
    topic,
    key,
    prompt,
    f.label + " " + f.description,
    f.search || !!f.urls?.length,
    false,
    temp,
  );
  return [
    {
      section: f.name,
      title: f.label,
      content:
        validate(text) + references([...new Set([...(f.urls || []), ...urls])]),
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
      if (!row || !Object.hasOwn(row, name))
        throw Error("Missing field " + name);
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
      ? { ...f, search: true, notes: "", urls: [], researchedAt: undefined }
      : f,
  );
}
