import PDFDocument from "pdfkit";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import { resolve } from "node:path";

export async function renderPdf(state) {
  if (
    state.records.length !== state.count ||
    state.records.some(
      (c) => !c.content?.trim() || c.validation?.status !== "passed",
    )
  )
    throw Error("Incomplete export");
  const doc = new PDFDocument({
    autoFirstPage: false,
    info: { Title: state.topic },
  });
  const chunks = [];
  const finished = new Promise((ok, fail) => {
    doc.on("data", (chunk) => chunks.push(chunk));
    doc.once("end", () => ok(Buffer.concat(chunks)));
    doc.once("error", fail);
  });
  doc.font(
    resolve(
      process.env.STUDIO_FONT ||
        "node_modules/@fontsource/noto-sans/files/noto-sans-latin-400-normal.woff2",
    ),
  );
  for (const [i, c] of state.records.entries()) {
    doc.addPage({ size: "A4", margin: 48 });
    doc
      .fontSize(10)
      .fillColor("#24665c")
      .text("PROINTERVIEW    /    CHAPTER " + (i + 1));
    doc
      .moveDown()
      .fontSize(20)
      .fillColor("#152942")
      .text(c.title)
      .moveDown(0.6);
    let code = false;
    for (const line of c.content.split("\n")) {
      if (line.trim().startsWith("```")) {
        code = !code;
        doc.moveDown(0.4);
        continue;
      }
      const heading = !code && /^#{1,5} /.test(line);
      doc
        .fontSize(code ? 9 : heading ? 14 : 10.5)
        .fillColor(code ? "#155857" : "#152942")
        .text(
          code
            ? line || " "
            : line.replace(/^#{1,5} /, "").replace(/\*\*/g, "") || " ",
          { lineGap: 3 },
        );
    }
  }
  doc.end();
  return finished;
}
export async function upload(job) {
  const s = job.state,
    doc = s.kind === "document";
  const body = doc
    ? await renderPdf(s)
    : Buffer.from(JSON.stringify(s.records, null, 2));
  const key = "exports/" + job._id + (doc ? ".pdf" : ".json");
  await new S3Client({}).send(
    new PutObjectCommand({
      Bucket: process.env.STUDIO_BUCKET,
      Key: key,
      Body: body,
      ContentType: doc ? "application/pdf" : "application/json",
      ServerSideEncryption: "AES256",
      ContentDisposition: "attachment",
    }),
  );
  return key;
}
