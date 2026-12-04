import ExcelJS from 'exceljs';
import readXlsxFile from 'read-excel-file/universal';
import {
  AccessiblePropertyOption,
  BULK_TRANSACTION_TEMPLATE_HEADERS,
} from './bulk-transaction-import';
import { CategoryDTO } from './types';

function formatUtcDateToIso(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function extractCellText(value: ExcelJS.CellValue): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) {
    return formatUtcDateToIso(value);
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value).trim();
  }
  if (typeof value === 'object') {
    if ('hyperlink' in value && typeof value.hyperlink === 'string') {
      return value.hyperlink.trim();
    }
    if ('text' in value && typeof value.text === 'string') {
      return value.text.trim();
    }
    if ('richText' in value && Array.isArray(value.richText)) {
      return value.richText.map((part) => part.text || '').join('').trim();
    }
    if ('result' in value && value.result !== undefined) {
      return extractCellText(value.result as ExcelJS.CellValue);
    }
  }
  return '';
}

function assertValidXlsxSignature(buffer: ArrayBuffer): void {
  if (!buffer || buffer.byteLength === 0) {
    throw new Error('The selected file is empty.');
  }
  const bytes = new Uint8Array(buffer, 0, Math.min(4, buffer.byteLength));
  // Legacy OLE2 (.xls) magic bytes: D0 CF 11 E0
  if (
    bytes.length >= 4 &&
    bytes[0] === 0xd0 &&
    bytes[1] === 0xcf &&
    bytes[2] === 0x11 &&
    bytes[3] === 0xe0
  ) {
    throw new Error(
      'This appears to be a legacy .xls (Excel 97-2003) file. Please save it as .xlsx (Excel Workbook) or .csv and upload again.'
    );
  }
  // Standard .xlsx is a ZIP archive starting with PK (0x50 0x4B)
  if (bytes.length < 2 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    throw new Error(
      'The selected file is not a valid .xlsx Excel workbook. Please export or save it as .xlsx or .csv.'
    );
  }
}

async function parseWithReadExcelFile(buffer: ArrayBuffer): Promise<string[][]> {
  const sheets = await readXlsxFile(buffer);
  if (!sheets || sheets.length === 0) {
    return [];
  }

  const targetSheet =
    sheets.find((s) => s.sheet.trim().toLowerCase() === 'transactions') || sheets[0];

  if (!targetSheet || !targetSheet.data) {
    return [];
  }

  const matrix: string[][] = [];
  for (const row of targetSheet.data) {
    const rowValues = row.map((cell) => {
      if (cell === null || cell === undefined) return '';
      if (cell instanceof Date) return formatUtcDateToIso(cell);
      return String(cell).trim();
    });
    if (rowValues.some((v) => v !== '')) {
      matrix.push(rowValues);
    }
  }
  return matrix;
}

async function parseWithExcelJs(buffer: ArrayBuffer): Promise<string[][]> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);

  const worksheet =
    workbook.getWorksheet('Transactions') || workbook.worksheets[0];

  if (!worksheet) {
    return [];
  }

  const matrix: string[][] = [];
  const maxCols = Math.max(
    worksheet.columnCount || 0,
    BULK_TRANSACTION_TEMPLATE_HEADERS.length
  );

  worksheet.eachRow({ includeEmpty: false }, (row) => {
    const rowValues: string[] = [];
    for (let col = 1; col <= maxCols; col++) {
      const cell = row.getCell(col);
      rowValues.push(extractCellText(cell.value));
    }
    if (rowValues.some((v) => v !== '')) {
      matrix.push(rowValues);
    }
  });

  return matrix;
}

/**
 * Parses an uploaded .xlsx workbook into a 2D string matrix compatible with
 * parseAndValidateBulkTransactionsMatrix.
 */
export async function parseXlsxToMatrix(buffer: ArrayBuffer): Promise<string[][]> {
  assertValidXlsxSignature(buffer);

  try {
    const matrix = await parseWithReadExcelFile(buffer);
    if (matrix.length > 0) {
      return matrix;
    }
  } catch (primaryErr) {
    console.warn('[BulkTransactionExcel] Primary XLSX parser failed, trying ExcelJS fallback:', primaryErr);
  }

  return parseWithExcelJs(buffer);
}

/**
 * Generates an Excel (.xlsx) transaction upload template with a pre-formatted
 * Transactions sheet and a Reference Guide sheet listing properties & categories.
 */
export async function generateBulkTransactionTemplateXlsx(options?: {
  samplePropertyRef?: string;
  sampleIncomeCategory?: string;
  sampleExpenseCategory?: string;
  properties?: AccessiblePropertyOption[];
  categories?: CategoryDTO[];
}): Promise<ArrayBuffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'PropertyLedge';
  workbook.created = new Date();

  const sheet = workbook.addWorksheet('Transactions', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });

  const colWidths = [16, 16, 24, 38, 12, 16, 12, 14, 24, 24, 24, 38];

  sheet.columns = BULK_TRANSACTION_TEMPLATE_HEADERS.map((header, idx) => ({
    header,
    key: header,
    width: colWidths[idx] || 18,
  }));

  // Style header row
  const headerRow = sheet.getRow(1);
  headerRow.height = 24;
  headerRow.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
    cell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF008F83' },
    };
    cell.alignment = { vertical: 'middle', horizontal: 'left' };
  });

  // Keep transaction_date column formatted as text so Excel preserves YYYY-MM-DD
  sheet.getColumn(1).numFmt = '@';

  const incomeCat = options?.sampleIncomeCategory || 'Rent';
  const expenseCat = options?.sampleExpenseCategory || 'Repairs & Maintenance';

  sheet.addRow([
    '2026-12-01',
    'expense',
    expenseCat,
    'EXAMPLE: Plumbing repair (replace or remove before importing)',
    150.0,
    'bank_transfer',
    'completed',
    'TXN-001',
    'Apex Plumbing Pty Ltd',
    'Optional notes',
    'plumbing_receipt_001.jpg',
    'https://example.com/receipts/plumbing_receipt_001.jpg',
  ]);

  sheet.addRow([
    '2026-12-02',
    'income',
    incomeCat,
    'EXAMPLE: Monthly rent payment (replace or remove before importing)',
    1800.0,
    'bank_transfer',
    'completed',
    'TXN-002',
    '',
    '',
    '',
    '',
  ]);

  // Add Excel dropdown validation for transaction_type, payment_method, and status (rows 2..1001)
  for (let r = 2; r <= 1001; r++) {
    sheet.getCell(`B${r}`).dataValidation = {
      type: 'list',
      allowBlank: true,
      formulae: ['"income,expense"'],
    };
    sheet.getCell(`F${r}`).dataValidation = {
      type: 'list',
      allowBlank: true,
      formulae: ['"bank_transfer,card,credit_card,debit_card,cash,cheque,direct_debit,stripe,bpay,other"'],
    };
    sheet.getCell(`G${r}`).dataValidation = {
      type: 'list',
      allowBlank: true,
      formulae: ['"completed,pending"'],
    };
  }

  // Reference Guide sheet
  const guide = workbook.addWorksheet('Reference Guide');
  guide.columns = [
    { width: 24 },
    { width: 32 },
    { width: 42 },
  ];

  guide.addRow(['PropertyLedge Bulk Transaction Upload — Reference Guide']).font = {
    bold: true,
    size: 13,
    color: { argb: 'FF008F83' },
  };
  guide.addRow([]);
  guide.addRow(['Field', 'Required?', 'Accepted Format / Notes']).font = { bold: true };
  guide.addRow(['transaction_date', 'Required', 'YYYY-MM-DD (e.g. 2026-12-01)']);
  guide.addRow(['transaction_type', 'Required', 'income or expense']);
  guide.addRow(['category', 'Required', 'Exact active category name for the transaction_type']);
  guide.addRow(['description', 'Optional', 'Up to 500 characters']);
  guide.addRow(['amount', 'Required', 'Positive number (e.g. 150.00)']);
  guide.addRow(['payment_method', 'Optional', 'bank_transfer, card, credit_card, debit_card, cash, cheque, direct_debit, stripe, bpay, other']);
  guide.addRow(['status', 'Optional', 'completed (default) or pending']);
  guide.addRow(['reference', 'Optional', 'Up to 100 characters']);
  guide.addRow(['vendor_name', 'Optional', 'Up to 200 characters']);
  guide.addRow(['notes', 'Optional', 'Up to 2000 characters']);
  guide.addRow(['image_name', 'Optional', 'Original receipt filename (e.g. receipt_001.jpg)']);
  guide.addRow(['image_url', 'Optional', 'Valid http:// or https:// URL reference']);

  if (options?.properties && options.properties.length > 0) {
    guide.addRow([]);
    guide.addRow(['Accessible Properties', 'Property Code', 'Property UUID']).font = { bold: true };
    for (const p of options.properties) {
      guide.addRow([p.name, p.property_id || '', p.id]);
    }
  }

  if (options?.categories && options.categories.length > 0) {
    guide.addRow([]);
    guide.addRow(['Active Categories', 'Transaction Type', '']).font = { bold: true };
    for (const c of options.categories) {
      if (c.is_active) {
        guide.addRow([c.name, c.transaction_type, '']);
      }
    }
  }

  return await workbook.xlsx.writeBuffer();
}
