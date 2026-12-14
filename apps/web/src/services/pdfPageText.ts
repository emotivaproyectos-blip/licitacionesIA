import * as pdfjs from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

export const MAX_PDF_BYTES = 15 * 1024 * 1024;
export const MAX_PDF_PAGES = 150;

export interface PdfTextPage {
  page: number;
  text: string;
}

export async function readPdfPages(file: Blob, signal: AbortSignal): Promise<PdfTextPage[]> {
  if (!file.size || file.size > MAX_PDF_BYTES) throw new Error('El PDF debe pesar entre 1 byte y 15 MB.');
  const data = new Uint8Array(await file.arrayBuffer());
  signal.throwIfAborted();
  if (!new TextDecoder().decode(data.subarray(0, 1024)).includes('%PDF-')) {
    throw new Error('Selecciona un archivo PDF válido.');
  }

  const task = pdfjs.getDocument({ data });
  const cancel = () => { void task.destroy().catch(() => undefined); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const pdf = await task.promise;
    if (pdf.numPages > MAX_PDF_PAGES) throw new Error(`Divide el PDF en archivos de hasta ${MAX_PDF_PAGES} páginas.`);
    const pages: PdfTextPage[] = [];
    for (let number = 1; number <= pdf.numPages; number++) {
      signal.throwIfAborted();
      const page = await pdf.getPage(number);
      const content = await page.getTextContent();
      const text = content.items.map(item => 'str' in item ? item.str + (item.hasEOL ? '\n' : ' ') : '').join('').trim();
      pages.push({ page: number, text });
      page.cleanup();
    }
    return pages;
  } finally {
    signal.removeEventListener('abort', cancel);
    if (!signal.aborted) await task.destroy();
  }
}
