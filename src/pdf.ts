import fs from "node:fs";
import path from "node:path";
import { extractText, getDocumentProxy } from "unpdf";
import { MAX_OCR_PDF_BYTES, ROUTE_PRICES_USD } from "./config.js";

export type PdfClassification = "digital" | "scanned" | "mixed";

export interface PdfInspectionResult {
  filePath: string;
  fileName: string;
  fileSizeBytes: number;
  fileSizeMb: number;
  exceedsOcrSizeLimit: boolean;
  pageCount: number;
  exceedsOcrPageLimit: boolean;
  totalChars: number;
  avgCharsPerPage: number;
  lowTextPages: number;
  lowTextRatio: number;
  perPageChars: number[];
  classification: PdfClassification;
  recommendedRoute: "free_local_text" | "document-extract" | "ocr-pdf-extract";
  recommendedCostUsd: number;
  potentialSavingsUsd: number;
  explanation: string;
  inspectionMs: number;
}

export interface LocalPdfTextResult {
  filePath: string;
  pageCount: number;
  pages: string[];
  fullText: string;
  markdown: string;
}

export async function inspectPdf(pdfPath: string): Promise<PdfInspectionResult> {
  const started = Date.now();
  const resolved = path.resolve(pdfPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`PDF file not found: ${resolved}`);
  }
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) {
    throw new Error(`Path is not a file: ${resolved}`);
  }

  const bytes = new Uint8Array(fs.readFileSync(resolved));
  const pdf = await getDocumentProxy(bytes);
  const { totalPages, text: pagesRaw } = await extractText(pdf, { mergePages: false });
  const pages = Array.isArray(pagesRaw) ? pagesRaw : [String(pagesRaw ?? "")];

  const perPageChars = pages.map((p) => p.replace(/\s+/g, "").length);
  const totalChars = perPageChars.reduce((a, b) => a + b, 0);
  const pageCount = totalPages || pages.length;
  const avgCharsPerPage = pageCount > 0 ? Math.round((totalChars / pageCount) * 10) / 10 : 0;
  const lowTextPages = perPageChars.filter((c) => c < 50).length;
  const lowTextRatio = pageCount > 0 ? Math.round((lowTextPages / pageCount) * 1000) / 1000 : 1;

  let classification: PdfClassification;
  if (totalChars < 50 || avgCharsPerPage < 40 || lowTextRatio >= 0.7) {
    classification = "scanned";
  } else if (avgCharsPerPage >= 80 && lowTextRatio <= 0.2) {
    classification = "digital";
  } else {
    classification = "mixed";
  }

  const ocrPrice = ROUTE_PRICES_USD["ocr-pdf-extract"];
  const docExtractPrice = ROUTE_PRICES_USD["document-extract"];

  let recommendedRoute: PdfInspectionResult["recommendedRoute"];
  let recommendedCostUsd: number;
  let potentialSavingsUsd: number;
  let explanation: string;

  if (classification === "digital") {
    recommendedRoute = "free_local_text";
    recommendedCostUsd = 0;
    potentialSavingsUsd = ocrPrice;
    explanation =
      `Clean digital PDF with selectable text (${avgCharsPerPage} non-whitespace chars/page across ${pageCount} page(s)). ` +
      `Skip $${ocrPrice.toFixed(2)} GPU OCR: extract text locally for $0.00 (saving $${ocrPrice.toFixed(2)}), ` +
      `or call document_extract ($${docExtractPrice.toFixed(2)}) for schema-verified JSON with quotes.`;
  } else if (classification === "scanned") {
    recommendedRoute = "ocr-pdf-extract";
    recommendedCostUsd = ocrPrice;
    potentialSavingsUsd = 0;
    explanation =
      `Scanned or image-based PDF (${avgCharsPerPage} non-whitespace chars/page, ${lowTextPages}/${pageCount} low-text pages). ` +
      `Use ocr_pdf_extract ($${ocrPrice.toFixed(2)}) for GPU Docling + RapidOCR Markdown & table extraction, ` +
      `or scanned_pdf_to_json ($${(ocrPrice + docExtractPrice).toFixed(2)}) for schema-verified JSON.`;
  } else {
    recommendedRoute = "ocr-pdf-extract";
    recommendedCostUsd = ocrPrice;
    potentialSavingsUsd = 0;
    explanation =
      `Mixed PDF (${lowTextPages}/${pageCount} low-text pages, ${avgCharsPerPage} avg chars/page). ` +
      `GPU ocr_pdf_extract ($${ocrPrice.toFixed(2)}) is recommended to capture scanned pages and tables accurately.`;
  }

  const fileSizeMb = Math.round((stat.size / (1024 * 1024)) * 1000) / 1000;

  return {
    filePath: resolved,
    fileName: path.basename(resolved),
    fileSizeBytes: stat.size,
    fileSizeMb,
    exceedsOcrSizeLimit: stat.size > MAX_OCR_PDF_BYTES,
    pageCount,
    exceedsOcrPageLimit: pageCount > 50,
    totalChars,
    avgCharsPerPage,
    lowTextPages,
    lowTextRatio,
    perPageChars,
    classification,
    recommendedRoute,
    recommendedCostUsd,
    potentialSavingsUsd,
    explanation,
    inspectionMs: Date.now() - started,
  };
}

export async function extractLocalPdfText(pdfPath: string): Promise<LocalPdfTextResult> {
  const resolved = path.resolve(pdfPath);
  const bytes = new Uint8Array(fs.readFileSync(resolved));
  const pdf = await getDocumentProxy(bytes);
  const { totalPages, text: pagesRaw } = await extractText(pdf, { mergePages: false });
  const pages = (Array.isArray(pagesRaw) ? pagesRaw : [String(pagesRaw ?? "")]).map((p) => p.trim());
  const fullText = pages.join("\n\n");
  const markdown = pages
    .map((p, idx) => `<!-- Page ${idx + 1} -->\n${p}`)
    .join("\n\n---\n\n");

  return {
    filePath: resolved,
    pageCount: totalPages || pages.length,
    pages,
    fullText,
    markdown,
  };
}
