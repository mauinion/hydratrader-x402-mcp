import fs from "node:fs";
import path from "node:path";

export interface ContextGuardInput {
  markdown: string;
  jsonData: unknown;
  summary: Record<string, unknown>;
  maxInlineChars: number;
  saveToPath?: string;
  outputDir: string;
  jobLabel: string;
}

export interface ContextGuardOutput {
  truncated_for_context: boolean;
  inline_chars: number;
  total_chars: number;
  saved_files?: {
    directory: string;
    markdown_path: string;
    json_path: string;
  };
  summary: Record<string, unknown>;
  content?: string;
  preview?: string;
}

function sanitizeLabel(label: string): string {
  return label.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "output";
}

export function applyContextGuard(input: ContextGuardInput): ContextGuardOutput {
  const totalChars = input.markdown.length;
  const shouldTruncate = totalChars > input.maxInlineChars;
  const shouldSave = Boolean(input.saveToPath) || shouldTruncate;

  let savedFiles: ContextGuardOutput["saved_files"];
  if (shouldSave) {
    const safeLabel = sanitizeLabel(input.jobLabel);
    const targetDir = input.saveToPath
      ? path.resolve(input.saveToPath)
      : path.resolve(input.outputDir, safeLabel);

    fs.mkdirSync(targetDir, { recursive: true });
    const mdPath = path.join(targetDir, `${safeLabel}.md`);
    const jsonPath = path.join(targetDir, `${safeLabel}.json`);

    fs.writeFileSync(mdPath, input.markdown, "utf8");
    fs.writeFileSync(jsonPath, JSON.stringify(input.jsonData, null, 2) + "\n", "utf8");

    savedFiles = {
      directory: targetDir,
      markdown_path: mdPath,
      json_path: jsonPath,
    };
  }

  if (shouldTruncate) {
    const previewLen = Math.min(2400, Math.max(400, Math.floor(input.maxInlineChars / 4)));
    const preview =
      input.markdown.slice(0, previewLen) +
      `\n\n... [truncated ${totalChars - previewLen} chars to protect your context window; full Markdown & JSON saved to disk]`;

    return {
      truncated_for_context: true,
      inline_chars: preview.length,
      total_chars: totalChars,
      saved_files: savedFiles,
      summary: input.summary,
      preview,
    };
  }

  return {
    truncated_for_context: false,
    inline_chars: totalChars,
    total_chars: totalChars,
    ...(savedFiles ? { saved_files: savedFiles } : {}),
    summary: input.summary,
    content: input.markdown,
  };
}
