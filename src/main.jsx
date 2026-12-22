import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { PDFDocument, rgb, StandardFonts } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist';
import { createWorker } from 'tesseract.js';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import './style.css';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

const LABEL_WIDTH = 4;
const LABEL_HEIGHT = 6;
const PAGE_MARGIN_PX = 40;
const EXPORT_DPI = 203;

function makeDownloadFileName(pageCount, mode, date = new Date()) {
  const pad = value => String(value).padStart(2, '0');
  const timeData = `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}${pad(date.getMonth() + 1)}${pad(date.getDate())}${String(date.getFullYear()).slice(-2)}`;
  return `${mode}_labels_${pageCount}_${timeData}.pdf`;
}

const AMAZON_INVOICE_MARKERS = /tax\s+invoice|bill\s+of\s+supply|cash\s+memo|invoice\s+(?:number|date|details|value)|sold\s+by\s*:/i;
const AMAZON_LABEL_MARKERS = /shipping\s+label|ship\s+to|deliver\s+to|tracking\s*(?:id|number|no\.?|#)|shipment\s*(?:id|number|no\.?|#)|amazon\s+logistics/i;
const AMAZON_ORDER_ID = /(?:^|\D)(\d{3})[\s‐‑‒–—−-]*(\d{7})[\s‐‑‒–—−-]*(\d{7})(?!\d)/;

function normalizeOrderId(value) {
  const match = (value || '').match(AMAZON_ORDER_ID);
  return match ? `${match[1]}-${match[2]}-${match[3]}` : '';
}

function orderMatchKey(value) {
  // OCR may put spaces between digits that belong to the same Order ID.
  const compact = String(value || '').replace(/(?<=\d)\s+(?=\d)/g, '');
  const orderId = normalizeOrderId(compact);
  if (orderId) return orderId.slice(-7);
  return compact.match(/(?<!\d)(\d{7})(?!\d)/g)?.at(-1) || '';
}



async function recognizeLabelOrderId(page, worker) {
  // Amazon A4 labels place the Order ID below the shipping address. Render
  // that region directly so the rest of the page is never rasterized for OCR.
  const region = { x: 25, y: 333, width: 550, height: 18 };
  const scale = 3;
  const viewport = page.getViewport({ scale });
  const crop = document.createElement('canvas');
  crop.width = region.width * scale;
  crop.height = region.height * scale;
  await page.render({
    canvasContext: crop.getContext('2d'),
    viewport,
    transform: [1, 0, 0, 1, -region.x * scale, -region.y * scale],
  }).promise;
  await worker.setParameters({ tessedit_pageseg_mode: '7' });
  const { data } = await worker.recognize(crop, {}, { blocks: false });
  crop.width = 0;
  crop.height = 0;
  return orderMatchKey(data.text);
}

function invoiceRows(text) {
  const orderLabel = text.match(/order\s+number\s*:?\s*([\s\S]{0,60})/i)?.[1] || '';
  const orderId = normalizeOrderId(orderLabel);
  const skuMatches = [...text.matchAll(/\bB[A-Z0-9]{9,}\s*\(\s*([^()]*(?:\([^()]*\)[^()]*)*)\s*\)/g)];
  const products = skuMatches.map((match, index) => {
    const after = text.slice(match.index + match[0].length, skuMatches[index + 1]?.index ?? text.length);
    const qty = after.match(/\s(\d+)\s+\S+\s*[\d,]+(?:\.\d{1,2})?\s+\d+(?:\.\d+)?%/)?.[1] || ''
    return { sku: match[1].replace(/\s+/g, ' ').trim(), qty };
  });
  return { orderId, products };
}

function findInvoiceForLabel(labelId, invoices, labelPageNo) {
  const usableInvoices = invoices.filter(invoice => invoice.products.length && invoice.products.every(product => product.sku && product.qty));
  const suffix = orderMatchKey(labelId);
  const suffixMatches = usableInvoices.filter(invoice => orderMatchKey(invoice.orderId) === suffix);
  if (suffixMatches.length === 1) return suffixMatches[0];
  if (suffixMatches.length > 1) return null;

  // If OCR only returns the middle 7-digit group, use it only when it points
  // to exactly one invoice. A suffix match always takes priority.
  const groupMatches = usableInvoices.filter(invoice => normalizeOrderId(invoice.orderId)?.split('-').includes(labelId));
  if (groupMatches.length === 1) return groupMatches[0];

  // Some Amazon label Order IDs are not OCR-readable. In the supplied combined
  // print, labels are followed by their invoices, so use the nearest next one.
  const nextInvoice = usableInvoices
    .filter(invoice => invoice.pageNo > labelPageNo)
    .sort((a, b) => a.pageNo - b.pageNo)[0];
  if (nextInvoice && nextInvoice.pageNo - labelPageNo <= 4) return nextInvoice;
  const previousInvoice = usableInvoices
    .filter(invoice => invoice.pageNo < labelPageNo)
    .sort((a, b) => b.pageNo - a.pageNo)[0];
  return previousInvoice && labelPageNo - previousInvoice.pageNo <= 4 ? previousInvoice : null;
}

function addAmazonProductsToLabel(page, products, font, bandX) {
  // Print quantity and SKU as one text line per product, below the label details.
  const band = { x: bandX, top: 185, width: 499, lineHeight: 16 };
  const printable = products.slice(0, 5).map(product => `Q-${product.qty} : ${product.sku}`);
  if (products.length > printable.length) printable[printable.length - 1] = 'More items: check this label';
  const bandHeight = printable.length * band.lineHeight + 6;
  page.drawRectangle({ x: band.x, y: band.top - bandHeight, width: band.width, height: bandHeight, color: rgb(1, 1, 1) });
  printable.forEach((line, index) => {
    const maxWidth = band.width - 12;
    const fontSize = Math.max(4, Math.min(12, maxWidth / font.widthOfTextAtSize(line, 12) * 12));
    page.drawText(line, {
      x: band.x + 6, y: band.top - 10 - index * band.lineHeight,
      size: fontSize, font, color: rgb(0, 0, 0),
    });
  });
}

function addAmazonOrderSummary(output, labelsToKeep, bold, regular) {
  const summary = new Map();
  for (const { invoice } of labelsToKeep) {
    for (const product of invoice?.products || []) {
      const row = summary.get(product.sku) || { orders: 0, qty: 0 };
      row.orders += 1;
      row.qty += Number(product.qty);
      summary.set(product.sku, row);
    }
  }
  const page = output.addPage([595.28, 841.89]);
  const x = 48;
  const tableWidth = 499;
  const columns = [x, x + 48, x + 338, x + 418, x + tableWidth];
  const rowHeight = 22;
  let top = 770;
  page.drawText('Amazon Order Summary', { x, y: 800, size: 20, font: bold, color: rgb(0, 0, 0) });
  const drawRow = (cells, isHeader = false) => {
    const bottom = top - rowHeight;
    for (let col = 0; col < 4; col++) {
      page.drawRectangle({ x: columns[col], y: bottom, width: columns[col + 1] - columns[col], height: rowHeight, borderColor: rgb(0, 0, 0), borderWidth: 1, color: isHeader ? rgb(0.92, 0.94, 0.97) : rgb(1, 1, 1) });
      page.drawText(String(cells[col]), { x: columns[col] + 8, y: bottom + 6, size: isHeader ? 11 : 10, font: isHeader ? bold : regular, color: rgb(0, 0, 0) });
    }
    top = bottom;
  };
  drawRow(['No.', 'SKU', 'Orders', 'Total Qty'], true);
  let number = 1;
  for (const [sku, row] of summary) {
    if (top - rowHeight < 48) break;
    drawRow([number++, sku.slice(0, 44), row.orders, row.qty]);
  }
}

function addAmazonTopMessage(page, value, font) {
  const text = String(value || '').trim().replace(/\s+/g, ' ');
  if (!text) return;
  const fontSize = Math.min(16, (page.getWidth() - 36) / font.widthOfTextAtSize(text, 12) * 16);
  const safeFontSize = Math.max(4, fontSize);
  const textWidth = font.widthOfTextAtSize(text, safeFontSize);
  page.drawText(text, {
    x: 18,
    y: page.getHeight() - 21,
    size: safeFontSize,
    font,
    color: rgb(0, 0, 0),
  });
}

async function getAmazonLabelLayout(sourcePage) {
  const operators = await sourcePage.getOperatorList();
  for (let index = 0; index < operators.fnArray.length; index++) {
    const operator = operators.fnArray[index];
    if (operator !== pdfjs.OPS.paintImageXObject && operator !== pdfjs.OPS.paintJpegXObject && operator !== pdfjs.OPS.paintInlineImageXObject) continue;
    for (let previous = index - 1; previous >= 0 && previous >= index - 4; previous--) {
      if (operators.fnArray[previous] !== pdfjs.OPS.transform) continue;
      const transform = operators.argsArray[previous];
      if (!transform || transform.length < 6) break;
      const left = transform[4];
      const imageWidth = Math.abs(transform[0]);
      const pageWidth = sourcePage.view[2] - sourcePage.view[0];
      const shift = (pageWidth - left - imageWidth - left) / 2;
      return { shift, tableX: left + 14 + shift };
    }
  }
  return { shift: 0, tableX: 14 };
}

async function centerAmazonLabelPage(output, destinationPage, sourceDocument, pageNo, shift) {
  if (Math.abs(shift) < 0.1) return;
  const sourcePage = await sourceDocument.getPage(pageNo - 1);
  const { width: pageWidth, height: pageHeight } = destinationPage.getSize();
  const mediaBox = sourcePage.getMediaBox();
  const embeddedPage = await output.embedPage(sourcePage, {
    left: mediaBox.x, bottom: mediaBox.y,
    right: mediaBox.x + mediaBox.width, top: mediaBox.y + mediaBox.height,
  });
  destinationPage.drawRectangle({ x: 0, y: 0, width: pageWidth, height: pageHeight, color: rgb(1, 1, 1) });
  destinationPage.drawPage(embeddedPage, { x: shift, y: 0, width: pageWidth, height: pageHeight });
}

async function findAmazonLabelPages(pdf) {
  const labelPages = [];
  for (let pageNo = 1; pageNo <= pdf.numPages; pageNo++) {
    const page = await pdf.getPage(pageNo);
    const content = await page.getTextContent();
    const pageText = content.items.map(item => item.str || '').join(' ').replace(/\s+/g, ' ').trim();
    if (AMAZON_INVOICE_MARKERS.test(pageText)) continue;
    // The supplied Amazon label pages are image based and have no searchable
    // text; retain those graphics unchanged while dropping empty/other pages.
    const operators = await page.getOperatorList();
    const hasLabelText = AMAZON_LABEL_MARKERS.test(pageText);
    const hasPageGraphics = operators.fnArray.some(fn =>
      fn === pdfjs.OPS.paintImageXObject
      || fn === pdfjs.OPS.paintJpegXObject
      || fn === pdfjs.OPS.paintInlineImageXObject,
    );
    if (hasLabelText || hasPageGraphics) labelPages.push(pageNo);
  }
  return labelPages;
}

// Use the shipping label's AWB and address text as anchors. Ink-density scanning
// can select dense invoice content elsewhere on the page.
async function findLabelCrop(page) {
  const [viewLeft, viewBottom, viewRight, viewTop] = page.view;
  const pageWidth = viewRight - viewLeft;
  const pageHeight = viewTop - viewBottom;
  if (pageWidth <= 5.5 * 72 && pageHeight <= 7 * 72) {
    return { x: 0, y: 0, width: pageWidth, height: pageHeight, pageWidth, pageHeight, view: page.view };
  }

  const items = (await page.getTextContent()).items.filter(item => item.str?.trim() && item.transform);
  const awb = items.find(item => /\bawb\b|air\s*way\s*bill|tracking\s*(?:id|no\.?|number)/i.test(item.str));
  const address = items.find(item => /shipping\s*\/\s*customer\s*address|shipping\s+address|ship\s+to|delivery\s+address/i.test(item.str));
  if (!awb || !address) {
    throw new Error('Could not locate the shipping label AWB and address on this page. No crop was made.');
  }

  const itemCenterX = item => item.transform[4] + (item.width || 0) / 2;
  const labelCenterX = (itemCenterX(awb) + itemCenterX(address)) / 2;
  const separator = items.find(item => /not\s+for\s+resale/i.test(item.str));
  const minimumBaseline = separator
    ? separator.transform[5] - 1
    : viewTop - 5 * 72;
  const labelItems = items.filter(item => {
    const baseline = item.transform[5];
    return baseline >= minimumBaseline
      && baseline <= viewTop
      && Math.abs(itemCenterX(item) - labelCenterX) <= 2.05 * 72;
  });
  if (labelItems.length < 8) {
    throw new Error('Could not isolate the shipping label from the invoice. No crop was made.');
  }

  const leftRightPadding = 4;
  const topPadding = 3;
  const bottomPadding = 8;
  const left = Math.max(viewLeft, Math.min(...labelItems.map(item => item.transform[4])) - leftRightPadding);
  const right = Math.min(viewRight, Math.max(...labelItems.map(item => item.transform[4] + (item.width || 0))) + leftRightPadding);
  const bottom = Math.max(viewBottom, Math.min(...labelItems.map(item => item.transform[5])) - bottomPadding);
  const top = Math.min(viewTop, Math.max(...labelItems.map(item => item.transform[5] + (item.height || 0))) + topPadding);
  return {
    x: left - viewLeft,
    y: viewTop - top,
    width: right - left,
    height: top - bottom,
    pageWidth,
    pageHeight,
    view: page.view,
  };
}

async function looksLikeFlipkartLabelPdf(pdf) {
  // Check a few opening pages so an unrelated PDF is rejected before we create
  // a downloadable file. Flipkart's print contains AWB and shipping fields plus
  // seller, item, or dispatch markers in the top label panel.
  for (let pageNo = 1; pageNo <= Math.min(pdf.numPages, 3); pageNo++) {
    const page = await pdf.getPage(pageNo);
    const pageTop = page.view[3];
    const topPanelStart = pageTop - 5.4 * 72;
    const content = await page.getTextContent();
    const labelText = content.items
      .filter(item => item.str?.trim() && item.transform?.[5] >= topPanelStart)
      .map(item => item.str)
      .join(' ')
      .toLowerCase();

    const hasTracking = /\bawb\b|air\s*way\s*bill|tracking\s*(?:id|no\.?|number)|shipment\s*(?:id|no\.?)/i.test(labelText);
    const markerGroups = [
      /shipping\s*\/\s*customer\s*address|shipping\s+address|ship\s+to|delivery\s+address/i,
      /flipkart|sku\s*id|sold\s+by|seller|gstin|ordered\s+through/i,
      /\bhbd\b|\bcpd\b|\bcod\b/i,
    ];
    const markerCount = markerGroups.filter(pattern => pattern.test(labelText)).length;
    if (hasTracking && markerCount >= 2) return true;
  }
  return false;
}

async function addCroppedPdfPage(sourcePdf, sourcePage, crop, output) {
  const [outPage] = await output.copyPages(sourcePdf, [sourcePage - 1]);
  const [xMin, yMin] = crop.view;
  const boxX = xMin + crop.x;
  const boxY = yMin + crop.pageHeight - crop.y - crop.height;
  const croppedLabel = await output.embedPage(outPage, {
    left: boxX,
    bottom: boxY,
    right: boxX + crop.width,
    top: boxY + crop.height,
  });
  const pageWidth = LABEL_WIDTH * 72;
  const pageHeight = LABEL_HEIGHT * 72;
  const margin = PAGE_MARGIN_PX * 72 / EXPORT_DPI;
  const page = output.addPage([pageWidth, pageHeight]);
  page.drawPage(croppedLabel, {
    x: margin,
    y: margin,
    width: pageWidth - margin * 2,
    height: pageHeight - margin * 2,
  });
}
function App() {
  const inputRef = useRef(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [message, setMessage] = useState('');
  const [uploadNotice, setUploadNotice] = useState('');
  const [result, setResult] = useState(null);
  const [fileName, setFileName] = useState('');
  const [selectedFilesByMode, setSelectedFilesByMode] = useState({ flipkart: [], amazon: [] });
  const [fileThumbnails, setFileThumbnails] = useState([]);
  const [mode, setMode] = useState('flipkart');
  const selectedFiles = selectedFilesByMode[mode];

  useEffect(() => {
    let cancelled = false;
    Promise.all(selectedFiles.map(async file => {
      try {
        const doc = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
        const page = await doc.getPage(1);
        const viewport = page.getViewport({ scale: 0.28 });
        const canvas = document.createElement('canvas');
        canvas.width = viewport.width;
        canvas.height = viewport.height;
        await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
        return canvas.toDataURL('image/jpeg', 0.72);
      } catch { return ''; }
    })).then(thumbnails => { if (!cancelled) setFileThumbnails(thumbnails); });
    return () => { cancelled = true; };
  }, [selectedFiles]);
  const [amazonWithSku, setAmazonWithSku] = useState(true);
  const [amazonOrderSummary, setAmazonOrderSummary] = useState(false);
  const [amazonTopText, setAmazonTopText] = useState('');

  useEffect(() => {
    if (!result?.url) return undefined;
    const link = document.createElement('a');
    link.href = result.url;
    link.download = result.downloadName;
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    link.remove();
    const resetTimer = window.setTimeout(() => {
      setResult(current => current?.url === result.url ? null : current);
      setMessage('');
      setFileName('');
    }, 1200);
    return () => {
      window.clearTimeout(resetTimer);
      URL.revokeObjectURL(result.url);
    };
  }, [result]);

  const processFile = useCallback(async inputFiles => {
    const files = Array.from(inputFiles || []).filter(file => file.type.includes('pdf') || file.name.toLowerCase().endsWith('.pdf'));
    if (!files.length) {
      setMessage('Choose one or more PDF files to get started.');
      return;
    }
    setSelectedFilesByMode(current => ({ ...current, [mode]: files }));
    let file = files[0];
    if (files.length > 1) {
      const combined = await PDFDocument.create();
      for (const selectedFile of files) {
        const document = await PDFDocument.load(await selectedFile.arrayBuffer());
        const pages = await combined.copyPages(document, document.getPageIndices());
        pages.forEach(page => combined.addPage(page));
      }
      file = new File([await combined.save()], 'combined-labels.pdf', { type: 'application/pdf' });
    }
    if (!file || (!file.type.includes('pdf') && !file.name.toLowerCase().endsWith('.pdf'))) {
      setMessage('Choose a PDF file to get started.');
      return;
    }
    setBusy(true); setProgress(0); setResult(null); setMessage('Reading PDF'); setFileName(files.map(item => item.name).join(', '));
    try {
      const source = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
      const output = await PDFDocument.create();
      const editableSource = await PDFDocument.load(await file.arrayBuffer());
      let outputPageCount;
      if (mode === 'amazon') {
        setMessage('Checking this PDF for Amazon shipping labels');
        if (await looksLikeFlipkartLabelPdf(source)) {
          setMessage('This looks like a Flipkart label PDF. Switch to the Flipkart tab to crop its labels.');
          return;
        }
        setMessage('Removing invoice pages and keeping Amazon shipping labels');
        setMessage(amazonWithSku ? 'Reading Amazon Order IDs and invoice items' : 'Finding Amazon shipping labels');
        const labels = [];
        const invoices = [];
        let ocrWorker = null;
        try {
          for (let pageNo = 1; pageNo <= source.numPages; pageNo++) {
            const page = await source.getPage(pageNo);
            const content = await page.getTextContent();
            const text = content.items.map(item => item.str || '').join(' ').replace(/\s+/g, ' ').trim();
            if (AMAZON_INVOICE_MARKERS.test(text)) invoices.push({ pageNo, ...invoiceRows(text) });
            else {
              const operators = await page.getOperatorList();
              const hasImages = operators.fnArray.some(fn => fn === pdfjs.OPS.paintImageXObject || fn === pdfjs.OPS.paintJpegXObject || fn === pdfjs.OPS.paintInlineImageXObject);
              if (AMAZON_LABEL_MARKERS.test(text) || hasImages) {
                let orderId = amazonWithSku ? orderMatchKey(text) : '';
                if (amazonWithSku && !orderId && hasImages) {
                  if (!ocrWorker) {
                    setMessage('Preparing Order ID recognition');
                    ocrWorker = await createWorker('eng', 1);
                    await ocrWorker.setParameters({ tessedit_char_whitelist: '0123456789-' });
                  }
                  setMessage(`Reading shipping label ${labels.length + 1}`);
                  orderId = await recognizeLabelOrderId(page, ocrWorker);
                }
                const layout = await getAmazonLabelLayout(page);
                labels.push({ pageNo, orderId, ...layout });
              }
            }
            setProgress(Math.round(pageNo / source.numPages * 60));
          }
        } finally {
          if (ocrWorker) await ocrWorker.terminate();
        }
        if (!labels.length) {
          setMessage('No Amazon shipping label pages were found. Please upload an Amazon label print PDF.');
          return;
        }
        // Some print batches contain blank, damaged, or otherwise incomplete
        // A SKU run must never silently produce a label with no SKU.
        const labelsToKeep = labels.map(label => {
          const invoice = amazonWithSku ? findInvoiceForLabel(label.orderId, invoices, label.pageNo) : null;
          const usableInvoice = invoice?.products.length && invoice.products.every(product => product.sku && product.qty) ? invoice : null;
          return { label, invoice: usableInvoice };
        });
        if (amazonWithSku && labelsToKeep.some(({ invoice }) => !invoice)) {
          const missingPages = labelsToKeep.filter(({ invoice }) => !invoice).map(({ label }) => label.pageNo).join(', ');
          setMessage(`SKU or quantity could not be read for label page${missingPages.includes(',') ? 's' : ''} ${missingPages}. Check that its invoice is included, the Order ID is readable, and the invoice shows the quantity. No incomplete PDF was created.`);
          return;
        }
        if (!labelsToKeep.length) {
          setMessage('No Amazon shipping label pages were found. Please upload an Amazon label print PDF.');
          return;
        }
        const hasAmazonTopText = amazonTopText.trim().length > 0;
        const font = amazonWithSku || hasAmazonTopText ? await output.embedFont(StandardFonts.HelveticaBold) : null;
        const summaryFont = amazonWithSku ? await output.embedFont(StandardFonts.Helvetica) : null;
        const copiedPages = await output.copyPages(editableSource, labelsToKeep.map(({ label }) => label.pageNo - 1));
        for (let index = 0; index < copiedPages.length; index++) {
          const page = copiedPages[index];
          const { label, invoice } = labelsToKeep[index];
          if (label) {
            await centerAmazonLabelPage(output, page, editableSource, label.pageNo, label.shift);
            addAmazonTopMessage(page, amazonTopText, font);
            if (invoice) addAmazonProductsToLabel(page, invoice.products, font, label.tableX);
          }
          output.addPage(page);
          setProgress(60 + Math.round(((index + 1) / copiedPages.length) * 40));
        }
        if (amazonWithSku && amazonOrderSummary) addAmazonOrderSummary(output, labelsToKeep, font, summaryFont);
        outputPageCount = labelsToKeep.length;
        if (amazonWithSku && amazonOrderSummary) outputPageCount += 1;
        setProgress(100);
      } else {
        setMessage('Checking for a Flipkart shipping label');
        if (!(await looksLikeFlipkartLabelPdf(source))) {
          setMessage('This PDF doesn’t look like a supported Flipkart label print. Please upload the Flipkart label PDF, not an invoice or unrelated document.');
          return;
        }
        for (let i = 1; i <= source.numPages; i++) {
          setMessage(`Finding label ${i} of ${source.numPages}`);
          const page = await source.getPage(i);
          const crop = await findLabelCrop(page);
          await addCroppedPdfPage(editableSource, i, crop, output);
          setProgress(Math.round((i / source.numPages) * 100));
        }
        outputPageCount = source.numPages;
      }
      const bytes = await output.save();
      const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
      setResult({ url, pages: outputPageCount, downloadName: makeDownloadFileName(outputPageCount, mode) });
      if (mode === 'amazon') {
        setMessage('Your Amazon labels are ready.');
      } else setMessage('Your cropped labels are ready.');
    } catch (error) {
      console.error(error);
      setMessage(error?.message || 'This PDF could not be processed. Please try another file.');
    } finally { setBusy(false); }
  }, [mode, amazonWithSku, amazonOrderSummary, amazonTopText]);

  const addSelectedFiles = files => {
    const pdfs = Array.from(files || []).filter(file => file.type.includes('pdf') || file.name.toLowerCase().endsWith('.pdf'));
    const currentKeys = new Set(selectedFiles.map(file => `${file.name}|${file.size}|${file.lastModified}`));
    const incomingKeys = new Set();
    const duplicateCount = pdfs.filter(file => {
      const key = `${file.name}|${file.size}|${file.lastModified}`;
      if (currentKeys.has(key) || incomingKeys.has(key)) return true;
      incomingKeys.add(key);
      return false;
    }).length;
    setSelectedFilesByMode(current => {
      const existing = current[mode];
      const seen = new Set(existing.map(file => `${file.name}|${file.size}|${file.lastModified}`));
      const newFiles = pdfs.filter(file => {
        const key = `${file.name}|${file.size}|${file.lastModified}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      return { ...current, [mode]: [...existing, ...newFiles] };
    });
    setUploadNotice(duplicateCount ? `${duplicateCount === 1 ? 'This PDF is' : 'These PDFs are'} already added. Duplicate uploads are skipped.` : '');
    if (pdfs.length) setMessage('');
  };
  const onInputChange = event => { addSelectedFiles(event.target.files); event.target.value = ''; };
  const onFileDragOver = event => {
    if (Array.from(event.dataTransfer.types).includes('Files')) {
      event.preventDefault();
      setIsDragOver(true);
    }
  };
  const onFileDragLeave = event => {
    if (!event.currentTarget.contains(event.relatedTarget)) setIsDragOver(false);
  };
  const onFileDrop = event => {
    const files = event.dataTransfer.files;
    if (!files?.length) return;
    event.preventDefault();
    setIsDragOver(false);
    addSelectedFiles(files);
  };

  return <div className={`app-shell theme-${mode}`} onDragOver={onFileDragOver} onDragLeave={onFileDragLeave} onDrop={onFileDrop}>
    <header className="topbar"><a className="brand" href="#"><span className="brand-icon">L</span><span>labelflow<span className="brand-dot">.</span></span></a><div className="topbar-note"><span className="lock">⌑</span> Private processing <span className="top-separator">·</span> Files stay on your device</div></header>
    <main className="main dashboard-layout">
      <aside className="platform-drawer"><div className="drawer-title">PLATFORMS</div>{!busy && <div className="platform-list"><button className={mode === 'flipkart' ? 'active' : ''} onClick={() => { setMode('flipkart'); setResult(null); setMessage(''); }}><span className="platform-icon flipkart-icon" aria-hidden="true"><b>F</b></span><span>Flipkart</span></button><button className={mode === 'amazon' ? 'active' : ''} onClick={() => { setMode('amazon'); setResult(null); setMessage(''); }}><span className="platform-icon amazon-icon" aria-hidden="true"><span>a</span><i /></span><span>Amazon</span></button></div>}</aside>
      <div className="workspace-column">
      <div className="hero"><div className="pill">{mode === 'amazon' ? 'AMAZON LABEL TOOL' : 'FLIPKART LABEL TOOL'}</div><h1>{mode === 'amazon' ? <>Invoices removed.<br/><span>Labels ready.</span></> : <>Labels cropped.<br/><span>Ready to print.</span></>}</h1></div>
      <div className="upload-heading"><span>↥</span><strong>Upload file</strong></div>
      {uploadNotice && !busy && <div className="upload-notice" role="status">ⓘ {uploadNotice}</div>}
      <section className={`drop-card ${isDragOver ? 'drop-active' : ''} ${busy ? 'is-busy' : ''}`}>
        {!busy && !result && <><div className="upload-prompt"><div className="upload-icon"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 16V4m0 0L7.5 8.5M12 4l4.5 4.5M5 14v5h14v-5"/></svg></div><p>Drag &amp; Drop your files or <button onClick={() => inputRef.current?.click()}>Browse</button></p></div>{selectedFiles.length > 0 && <div className="selected-file-row" aria-label="Selected PDF files">{selectedFiles.map((file, index) => <div className="selected-file-card" key={`${file.name}-${index}`} title={file.name}><button className="remove-file-button" type="button" aria-label={`Remove ${file.name}`} onClick={() => setSelectedFilesByMode(current => ({ ...current, [mode]: current[mode].filter((_, fileIndex) => fileIndex !== index) }))}>×</button>{fileThumbnails[index] ? <img src={fileThumbnails[index]} alt="" /> : <div className="file-thumbnail-placeholder">PDF</div>}<span>{file.name}</span></div>)}</div>}</>}
        {busy && <div className="processing"><div className="spinner"></div><h2>{mode === 'amazon' ? 'Keeping your Amazon labels' : 'Working through your labels'}</h2><p>{message}</p><div className="progress-track"><div className="progress-fill" style={{width: `${Math.max(5, progress)}%`}} /></div><div className="progress-caption"><span>{mode === 'amazon' ? 'Removing invoice pages' : 'Auto-cropping pages'}</span><span>{progress}%</span></div></div>}
        {!busy && result && <div className="ready"><div className="ready-tag">ALL DONE</div><h2>Your labels are ready.</h2><p><strong>{result.pages} label{result.pages === 1 ? '' : 's'}</strong> {mode === 'amazon' ? 'kept from' : 'cropped from'} {fileName}</p><a className="button primary download" href={result.url} download={result.downloadName} onClick={() => {
          const downloadUrl = result.url;
          // Give the browser time to start downloading the generated PDF blob.
          window.setTimeout(() => {
            setResult(current => {
              if (current?.url !== downloadUrl) return current;
              URL.revokeObjectURL(downloadUrl);
              return null;
            });
            setMessage('');
            setFileName('');
          }, 1000);
        }}>Download {mode === 'amazon' ? 'labels' : 'cropped PDF'} <span>↓</span></a><button className="button text-button" onClick={() => {setResult(null);setMessage('');inputRef.current?.click()}}>{mode === 'amazon' ? 'Process another PDF' : 'Crop another PDF'}</button></div>}
        <input ref={inputRef} className="file-input" type="file" accept="application/pdf,.pdf" multiple onChange={onInputChange}/>
      </section>
      {!busy && !result && <div className="upload-footer"><span>{mode === 'amazon' && amazonWithSku && amazonOrderSummary ? '3 settings on' : mode === 'amazon' && amazonWithSku ? '1 setting on' : 'No settings on'}</span>{selectedFiles.length > 0 && <button className="button primary process-files-button" onClick={() => processFile(selectedFiles)}>▷ &nbsp; Proceed</button>}</div>}
      {message && !busy && !result && <div className="error-message" role="status">{message}</div>}
      <section className="how"><div className="how-heading"><span>MADE FOR QUICK SHIPPING</span><h2>{mode === 'amazon' ? 'Keep labels. Drop invoice pages.' : 'From print file to label file.'}</h2></div><div className="steps"><article><div className="step-icon">01</div><div><h3>Upload your PDF</h3><p>Single page or a whole batch of labels.</p></div></article><article><div className="step-icon green">✦</div><div><h3>{mode === 'amazon' ? 'We remove invoice pages' : 'We find the top label'}</h3><p>{mode === 'amazon' ? 'Shipping label pages stay full size.' : 'Each page is cropped automatically.'}</p></div></article><article><div className="step-icon">↓</div><div><h3>Download and print</h3><p>{mode === 'amazon' ? 'Original label pages, with invoices removed.' : 'One label per 4 × 6 inch PDF page.'}</p></div></article></div></section>
      <div className="privacy"><span>⌑</span> Your PDF is processed locally in your browser. It is never uploaded to a server.</div>
      </div>
      <aside className="options-drawer"><h2>{mode === 'amazon' ? 'Amazon settings' : 'Flipkart settings'}</h2><p>Saved for this session</p>{mode === 'amazon' ? <><label className="amazon-sku-option"><input type="checkbox" checked={amazonWithSku} disabled={busy} onChange={event => setAmazonWithSku(event.target.checked)} /><span>Print SKU on labels</span></label><label className="amazon-sku-option"><input type="checkbox" checked={amazonOrderSummary} disabled={busy || !amazonWithSku} onChange={event => setAmazonOrderSummary(event.target.checked)} /><span>Include order summary</span></label><label className="amazon-top-text-option"><span>Optional text at label top</span><input type="text" value={amazonTopText} maxLength={120} disabled={busy} onChange={event => setAmazonTopText(event.target.value)} placeholder="Add text for the label" /></label></> : <div className="settings-empty">More Flipkart options can be added here.</div>}</aside>
    </main>
    <footer><span>labelflow<span className="brand-dot">.</span></span><span>Created by Bhaudip Anghan</span><span>Made for a smoother shipping day</span></footer>
  </div>;
}

createRoot(document.getElementById('root')).render(<React.StrictMode><App /></React.StrictMode>);
