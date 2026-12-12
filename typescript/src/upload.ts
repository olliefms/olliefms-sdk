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
  /** The document's fields, such as type and the records it links to (see the server's documents.create). */
  metadata: Record<string, unknown>;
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
  form.append("metadata", new Blob([JSON.stringify(upload.metadata)], { type: "application/json" }));
  upload.pages.forEach((page, i) => {
    const input = isPageInput(page) ? page : { data: page };
    form.append("page", toBlob(input.data, input.contentType), input.filename ?? `page-${i + 1}`);
  });
  return form;
}
