import type { components } from "./generated/schema.js";

/** A page's bytes: a Blob or File (browsers, Node's `fs.openAsBlob`), or raw bytes. */
export type PageData = Blob | ArrayBuffer | Uint8Array;

export interface PageInput {
  data: PageData;
  /** Sent as the part's file name. Default `page-<n>`. */
  filename?: string;
  /** The server tells the type from the bytes; this only labels the part. */
  contentType?: string;
}

/** A document upload: its metadata and one or more pages, in order. */
export interface DocumentUpload {
  /** The document's type, the records it links to, and its other fields. */
  metadata: components["schemas"]["DocumentCreate"];
  pages: (PageData | PageInput)[];
}

function isPageInput(p: PageData | PageInput): p is PageInput {
  return typeof p === "object" && p !== null && "data" in p && !(p instanceof Uint8Array);
}

function toBlob(data: PageData, contentType: string | undefined): Blob {
  if (data instanceof Blob) return contentType && !data.type ? new Blob([data], { type: contentType }) : data;
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  // Copy into a plain ArrayBuffer-backed view, which every BlobPart accepts.
  return new Blob([new Uint8Array(bytes)], contentType ? { type: contentType } : {});
}

/** Builds the multipart body the server expects: a `metadata` JSON part, then one `page` part per page. */
export function documentForm(upload: DocumentUpload): FormData {
  if (!upload.pages.length) throw new TypeError("A document upload needs at least one page");
  const form = new FormData();
  // A plain field: as a Blob it would arrive as a file.
  form.append("metadata", JSON.stringify(upload.metadata));
  upload.pages.forEach((page, i) => {
    const input = isPageInput(page) ? page : { data: page };
    form.append("page", toBlob(input.data, input.contentType), input.filename ?? `page-${i + 1}`);
  });
  return form;
}

/** A request body that is the file itself: a Blob or File with its type, or bytes and theirs. */
export type FileBody = Blob | { data: PageData; contentType: string };

export function fileBody(file: FileBody): Blob {
  const blob = file instanceof Blob ? file : toBlob(file.data, file.contentType);
  if (!blob.type) throw new TypeError("The file needs a content type, such as image/png");
  return blob;
}

/** The file name a download came with (Content-Disposition), if any. */
export function downloadName(res: Response): string | undefined {
  const header = res.headers.get("content-disposition");
  if (!header) return undefined;
  const encoded = /filename\*\s*=\s*utf-8'[^']*'([^;]+)/i.exec(header)?.[1];
  if (encoded) {
    try {
      return decodeURIComponent(encoded.trim());
    } catch {}
  }
  const plain = /filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]+))/i.exec(header);
  return plain?.[1]?.replace(/\\(.)/g, "$1") ?? plain?.[2]?.trim();
}
