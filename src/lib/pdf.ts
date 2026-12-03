/** Minimal, dependency-free PDF table writer for operational reports. */

const PAGE_WIDTH = 595;
const PAGE_HEIGHT = 842;
const MARGIN = 40;
const LINE_HEIGHT = 11;
const BOTTOM = 40;

function escapePdf(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

function toAscii(value: unknown): string {
  return String(value ?? "")
    .replace(/[^\x20-\x7E]/g, "?")
    .slice(0, 90);
}

function wrap(value: string, width: number): string[] {
  const words = value.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    const next = current ? `${current} ${word}` : word;
    if (next.length > width && current) {
      lines.push(current);
      current = word;
    } else {
      current = next;
    }
  }
  if (current) lines.push(current);
  return lines.length ? lines : [""];
}

export function tablePdf(title: string, rows: Record<string, unknown>[]): Buffer {
  const columns = rows.length ? Object.keys(rows[0]) : ["message"];
  const data = rows.length ? rows : [{ message: "No records for this period" }];
  const colWidth = Math.max(8, Math.floor((PAGE_WIDTH - MARGIN * 2) / Math.max(1, columns.length)));
  const pages: string[][] = [];
  let page: string[] = [];

  page.push(`BT /F2 14 Tf ${MARGIN} ${PAGE_HEIGHT - 50} Td (${escapePdf(toAscii(title))}) Tj ET`);
  page.push(`BT /F1 8 Tf ${MARGIN} ${PAGE_HEIGHT - 66} Td (${escapePdf(new Date().toISOString().slice(0, 10))}) Tj ET`);
  let y = PAGE_HEIGHT - 88;
  const header = columns.map((c) => toAscii(c).padEnd(Math.max(4, colWidth / 5)).slice(0, Math.max(4, colWidth / 5))).join(" ");
  page.push(`BT /F2 7 Tf ${MARGIN} ${y} Td (${escapePdf(header)}) Tj ET`);
  y -= LINE_HEIGHT;

  for (const row of data) {
    const cells = columns.map((c) => toAscii(row[c]));
    const wrapped = cells.map((cell) => wrap(cell, Math.max(8, Math.floor(colWidth / 5))));
    const height = Math.max(...wrapped.map((w) => w.length));
    if (y - height * LINE_HEIGHT < BOTTOM) {
      pages.push(page);
      page = [];
      y = PAGE_HEIGHT - 50;
    }
    for (let i = 0; i < height; i += 1) {
      const line = wrapped.map((w) => (w[i] ?? "").padEnd(Math.max(4, Math.floor(colWidth / 5))).slice(0, Math.max(4, Math.floor(colWidth / 5)))).join(" ");
      page.push(`BT /F1 7 Tf ${MARGIN} ${y} Td (${escapePdf(line)}) Tj ET`);
      y -= LINE_HEIGHT;
    }
    y -= 2;
  }
  pages.push(page);

  const objects: string[] = [];
  const pageIds = pages.map((_, i) => 4 + i * 2);
  objects.push("<< /Type /Catalog /Pages 2 0 R >>");
  objects.push(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`);
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  pages.forEach((lines, index) => {
    const contentId = pageIds[index] + 1;
    const content = lines.join("\n");
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] /Resources << /Font << /F1 3 0 R /F2 ${4 + pages.length * 2} 0 R >> >> /Contents ${contentId} 0 R >>`
    );
    objects.push(`<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`);
  });
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>");

  let output = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(output, "latin1"));
    output += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(output, "latin1");
  output += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) output += `${String(offset).padStart(10, "0")} 00000 n \n`;
  output += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(output, "latin1");
}
