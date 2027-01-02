// Keep the legacy interactive editor available. This entry point is enabled only
// when the private queue, KMS and export bucket have been configured.
export let openGeneration = () => {};
const endpoint = "/api/studio/jobs";
async function request(url = endpoint, payload) {
  const token = sessionStorage.getItem("sessionToken") || "";
  const response = await fetch(url, {
    signal: AbortSignal.timeout(payload ? 30000 : 8000),
    cache: "no-store",
    headers: {
      "Content-Type": "application/json",
      ...(/^[a-f0-9]{64}$/.test(token) ? { "x-tab-selector": token } : {}),
    },
    ...(payload ? { method: "POST", body: JSON.stringify(payload) } : {}),
  });
  const data = await response.json();
  if (!response.ok) throw Error(data.error || "Unable to reach Studio.");
  return data;
}

function mount(info) {
  const host = document.createElement("aside");
  document.body.append(host);
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `<style>
  :host{font:14px/1.5 system-ui;color:#172b39}
  *{box-sizing:border-box}
  button,input,select,textarea{font:inherit;border:1px solid #cad8df;border-radius:8px;padding:8px;color:inherit;background:white}
  button{cursor:pointer;font-weight:600}button:hover{border-color:#067064}button:disabled{opacity:.6}
  .action{background:#086b60;color:white;padding:10px 15px;border:0}
  #open{position:fixed;bottom:16px;right:18px;z-index:980;border-radius:22px;box-shadow:0 3px 14px #172b3926}
  dialog{margin:0 0 0 auto;color:inherit;width:min(520px,100%);height:100dvh;max-height:100dvh;max-width:100%;border:0;padding:0 22px 24px}
  dialog::backdrop{background:#101d2d66}
  header,.pair,footer{display:flex;align-items:center;justify-content:space-between;gap:10px}
  header{position:sticky;top:0;background:white;z-index:1}
  h2{letter-spacing:-.5px}h3{margin:0 0 6px;overflow-wrap:anywhere}
  label{display:block;flex:1;min-width:0;margin:6px 0;font-weight:600}
  textarea,input:not([type=checkbox]),select,progress{width:100%;display:block;margin-top:4px}
  input,textarea,select{font-weight:400}
  article,details{border:1px solid #d9e3e7;padding:14px;border-radius:12px;margin:12px 0}
  summary{cursor:pointer;font-weight:650}
  p,small{color:#485f6f}p{margin:6px 0}footer{justify-content:start;flex-wrap:wrap;margin-top:10px}
  progress{accent-color:#086b60}#notice{color:#87430d}pre{white-space:pre-wrap;overflow-wrap:anywhere;max-height:45vh;overflow:auto}
  </style><button id="open" class="action">Generation Center</button>
  <dialog aria-label="Generation Center"><header><h2>Generation Center</h2><button id="close">Close</button></header>
  <p id="notice" role="status"></p>
  <details id="new"><summary>New background job</summary>
  <form><label>Topic or instructions<textarea name="topic" required minlength="2" maxlength="3000" placeholder="Java from basics to advanced"></textarea></label>
  <div class="pair"><label>Output<select name="kind"><option value="document">Document</option><option value="tabular">Dataset</option></select></label>
  <label id="quantity"><span>Chapters (5–20)</span><input name="count" type="number" min="5" max="20" value="14" required></label></div>
  <label>Depth<select name="mode"><option>Economy</option><option selected>Balanced</option><option>Detailed</option></select></label>
  <small>Detailed needs live research. Broad courses may benefit from 20 chapters.</small>
  <label>Save in<select name="folder"><option value="">My files</option></select></label>
  <label id="continue">Generate next part of<select name="parent"><option value="">Start a new document</option></select></label>
  <div class="pair"><label>Access<select name="access"><option value="custom">Custom API</option></select></label>
  <label>Provider<select name="provider"><option value="gemini">Gemini</option><option value="perplexity">Perplexity</option><option value="openai">OpenAI</option><option value="anthropic">Anthropic</option></select></label></div>
  <div id="credentials"><label>Custom API key<input autocomplete="off" type="password" name="secret"></label>
  <label><input type="checkbox" name="consent"> Allow temporary encrypted storage for this job and provider charges, if applicable.</label></div>
  <p>Work continues after closing this tab. Use only non-sensitive information. The selected provider receives your instructions and any prior part summaries.</p>
  <button class="action">Start background job</button></form></details>
  <section id="preview"></section><section id="jobs"></section></dialog>`;
  const $ = (s) => root.querySelector(s),
    form = $("form"),
    f = form.elements,
    dialog = $("dialog");
  const notice = (t) => ($("#notice").textContent = t);
  const report = (e) => notice(e.message || "Please retry.");
  if (info.integrated) {
    f.access.add(new Option("Integrated API", "integrated"));
    f.access.value = "integrated";
  }
  function access() {
    const custom = f.access.value === "custom";
    if (!custom) f.provider.value = "gemini";
    f.provider.disabled = !custom;
    $("#credentials").hidden = !custom;
    f.secret.required = f.consent.required = custom;
  }
  access();
  f.access.onchange = access;
  let folders = [],
    files = [];
  function parents() {
    $("#continue").hidden = f.kind.value !== "document";
    f.parent.length = 1;
    for (const item of files.filter(
      (x) =>
        x.contentType === "document" && (x.folderId || "") === f.folder.value,
    ))
      f.parent.add(new Option(item.title, item.id));
  }
  function destinations() {
    f.folder.length = 1;
    for (const item of folders.filter((x) => x.type === f.kind.value))
      f.folder.add(new Option(item.name, item.id));
    parents();
  }
  f.folder.onchange = parents;
  f.kind.onchange = () => {
    const doc = f.kind.value === "document";
    $("#quantity span").textContent = doc ? "Chapters (5–20)" : "Rows (10–500)";
    Object.assign(
      f.count,
      doc ? { min: 5, max: 20, value: 14 } : { min: 10, max: 500, value: 50 },
    );
    destinations();
  };
  const creds = () => ({
    key: f.secret.value.trim(),
    consent: f.consent.checked,
  });
  const clear = () => {
    f.secret.value = "";
    f.consent.checked = false;
  };
  form.onsubmit = async (e) => {
    e.preventDefault();
    const button = form.querySelector("button");
    button.disabled = true;
    try {
      const spec = {
        topic: f.topic.value,
        kind: f.kind.value,
        count: Number(f.count.value),
        mode: f.mode.value,
        folderId: f.folder.value || null,
        parentId: f.parent.value || null,
        access: f.access.value,
        provider: f.provider.value,
      };
      await request(endpoint, {
        spec,
        ...(spec.access === "custom" ? creds() : {}),
      });
      clear();
      $("#new").open = false;
      notice("Saved. You can leave this page and come back later.");
      await refresh();
    } catch (e) {
      report(e);
    } finally {
      button.disabled = false;
    }
  };
  const time = (t) =>
    new Date(t).toLocaleString(undefined, {
      dateStyle: "short",
      timeStyle: "short",
    });
  function add(parent, tag, value) {
    const el = document.createElement(tag);
    el.textContent = value;
    parent.append(el);
    return el;
  }
  function show(list) {
    const active = list.filter((j) => j.status === "active").length;
    $("#open").textContent = active
      ? "Generating · " + active
      : "Generation Center";
    const area = $("#jobs");
    area.replaceChildren();
    for (const j of list) {
      const row = add(area, "article", "");
      add(row, "h3", j.topic);
      add(row, "small", [j.mode, j.provider, j.status, j.stage].join(" · "));
      Object.assign(add(row, "progress", ""), { max: 100, value: j.percent });
      add(
        row,
        "p",
        j.completed +
          " / " +
          j.count +
          (j.kind === "document" ? " chapters" : " rows") +
          " · " +
          j.percent +
          "%",
      );
      add(
        row,
        "p",
        j.eta
          ? "Estimated finish " + time(j.eta)
          : j.finished
            ? "Finished " + time(j.finished)
            : "Started " + time(j.started),
      );
      if (j.reason)
        add(
          row,
          "p",
          j.reason + (j.due > Date.now() ? " · next check " + time(j.due) : ""),
        );
      if (j.feedback.length) add(row, "p", j.feedback.join(", "));
      add(
        row,
        "small",
        j.requests +
          " attempts · " +
          j.tokens +
          " reported tokens · " +
          j.sources +
          " source links",
      );
      const controls = add(row, "footer", "");
      function action(label, fn) {
        const button = add(controls, "button", label);
        button.onclick = async () => {
          button.disabled = true;
          try {
            await fn();
          } catch (e) {
            report(e);
          } finally {
            button.disabled = false;
          }
        };
      }
      if (j.completed)
        action("Preview", async () => {
          const data = await request(endpoint + "?preview=1&id=" + j.id);
          const box = $("#preview");
          box.replaceChildren();
          add(box, "button", "Hide preview").onclick = () =>
            box.replaceChildren();
          add(
            box,
            "pre",
            data.records
              .map((x) => x.content || JSON.stringify(x))
              .join("\n\n"),
          );
          box.scrollIntoView();
        });
      if (j.status === "done")
        action("Download", async () => {
          const { url } = await request(endpoint + "?id=" + j.id);
          location.assign(url);
        });
      if (!["cancelled", "done"].includes(j.status)) {
        for (const cmd of [
          j.status === "active" ? "pause" : "resume",
          "cancel",
        ])
          action(cmd, async () => {
            if (cmd === "cancel" && !confirm("Cancel this generation?")) return;
            const auth = cmd === "resume" && j.access === "custom";
            if (auth) {
              $("#new").open = true;
              f.access.value = "custom";
              access();
              f.provider.value = j.provider;
              if (!creds().key || !creds().consent) {
                f.secret.focus();
                return notice(
                  "Enter the " +
                    j.provider +
                    " key above, consent and click resume again.",
                );
              }
              if (!confirm("Resume with this " + j.provider + " API key?"))
                return;
            }
            await request(endpoint, {
              id: j.id,
              action: cmd,
              ...(auth ? creds() : {}),
            });
            clear();
            await refresh();
          });
      }
      const log = add(row, "details", "");
      add(log, "summary", "Activity");
      for (const e of j.events) add(log, "p", time(e.at) + " · " + e.message);
    }
  }
  let latest = 0;
  async function refresh() {
    const seq = ++latest;
    const data = await request();
    if (seq === latest) show(data.jobs || []);
  }
  openGeneration = async (options) => {
    dialog.showModal();
    try {
      await refresh();
      [folders, files] = await Promise.all([
        request("/api/synthetic/folders"),
        request("/api/synthetic/files?scope=mine"),
      ]);
      if (options) {
        $("#new").open = true;
        f.kind.value = options.kind;
        f.kind.onchange();
        if (options.mode) f.mode.value = options.mode;
        if (options.access) {
          f.access.value = options.access;
          access();
        }
        if (options.count) f.count.value = options.count;
        f.topic.value = options.topic || "";
        if (options.folder) {
          f.folder.value = options.folder;
          parents();
          if (options.next && f.parent.length > 1) {
            f.parent.selectedIndex = 1;
            f.topic.value =
              "Generate the next part of " + f.parent.selectedOptions[0].text;
            notice(
              "Confirm the source document and describe what to cover next.",
            );
          } else notice("Choose a folder containing a document to continue.");
        }
      } else destinations();
    } catch (e) {
      report(e);
    }
  };
  $("#open").onclick = () => openGeneration();
  $("#close").onclick = () => dialog.close();
  dialog.onclose = clear;
  $("#new").open = !info.jobs.length;
  show(info.jobs);
  setInterval(() => {
    if (
      !document.hidden &&
      (!dialog.open || !root.querySelector("article details[open]"))
    )
      refresh().catch(report);
  }, 15000);
}
export const studioAccess = await request().catch(() => ({
  enabled: false,
  integrated: false,
}));
if (studioAccess.enabled) mount(studioAccess);
