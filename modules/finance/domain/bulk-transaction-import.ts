import {
  CategoryDTO,
  PaymentMethod,
  TransactionStatus,
  TransactionType,
} from './types';
import { isValidHttpUrl, paymentMethodSchema } from './validation';

export const MAX_BULK_TRANSACTION_FILE_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB
export const MAX_BULK_TRANSACTION_ROWS = 1000;

export const BULK_TRANSACTION_TEMPLATE_HEADERS = [
  'transaction_date',
  'transaction_type',
  'category',
  'description',
  'amount',
  'payment_method',
  'status',
  'reference',
  'vendor_name',
  'notes',
  'image_name',
  'image_url',
] as const;

export const REQUIRED_CSV_COLUMNS = [
  'transaction_date',
  'transaction_type',
  'category',
  'amount',
] as const;

export interface AccessiblePropertyOption {
  id: string;
  name: string;
  property_id?: string | null;
  address_line_1?: string | null;
}

export interface ParsedCsvRow {
  rowNumber: number; // 1-based data row index (excluding header)
  raw: Record<string, string>;
}

export interface ValidatedBulkTransactionRow {
  rowNumber: number;
  isValid: boolean;
  errors: string[];
  // Display values
  transaction_date: string;
  transaction_type: string;
  property_label: string;
  category_label: string;
  description: string;
  amount_display: string;
  image_name: string;
  image_url: string;
  // Resolved payload (present when isValid === true)
  resolved?: {
    transaction_date: string;
    transaction_type: TransactionType;
    property_id: string;
    transaction_category_id: string;
    amount: number;
    description: string | null;
    payment_method: PaymentMethod;
    status: TransactionStatus;
    reference: string | null;
    vendor_name: string | null;
    notes: string | null;
    image_name: string | null;
    image_url: string | null;
  };
}

export interface BulkTransactionParseResult {
  success: boolean;
  fileError?: string;
  headers: string[];
  rows: ValidatedBulkTransactionRow[];
  summary: {
    totalRows: number;
    validCount: number;
    invalidCount: number;
    totalIncome: number;
    totalExpenses: number;
  };
}

/**
 * RFC-4180 compliant CSV parser supporting UTF-8 BOM, quoted fields,
 * embedded commas/newlines, escaped quotes (""), and CRLF/LF endings.
 */
export function parseCsvMatrix(csvText: string): string[][] {
  const text = csvText.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentField = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        currentField += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        currentField += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      currentRow.push(currentField.trim());
      currentField = '';
    } else if (ch === '\r' && next === '\n') {
      currentRow.push(currentField.trim());
      rows.push(currentRow);
      currentRow = [];
      currentField = '';
      i++;
    } else if (ch === '\n' || ch === '\r') {
      currentRow.push(currentField.trim());
      rows.push(currentRow);
      currentRow = [];
      currentField = '';
    } else {
      currentField += ch;
    }
  }

  if (inQuotes) {
    throw new Error('The CSV file has an unclosed quotation mark.');
  }

  if (currentField.length > 0 || currentRow.length > 0) {
    currentRow.push(currentField.trim());
    rows.push(currentRow);
  }

  return rows;
}

export function isValidCalendarDate(dateStr: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const [y, m, d] = dateStr.split('-').map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

export function parsePositiveAmount(raw: string): number | null {
  const cleaned = raw.trim();
  if (!cleaned) return null;
  // Allow optional leading $ and standard comma thousand separators, disallow negative signs or text
  const normalized = cleaned.replace(/^\$\s*/, '').replace(/,/g, '');
  if (!/^\d+(?:\.\d{1,4})?$/.test(normalized)) return null;
  const num = Number(normalized);
  if (!Number.isFinite(num) || num <= 0) return null;
  return Math.round(num * 100) / 100;
}

const PAYMENT_METHOD_ALIASES: Record<string, PaymentMethod> = {
  bank_transfer: 'bank_transfer',
  'bank transfer': 'bank_transfer',
  transfer: 'bank_transfer',
  eft: 'bank_transfer',
  cash: 'cash',
  card: 'card',
  credit_card: 'credit_card',
  'credit card': 'credit_card',
  debit_card: 'debit_card',
  'debit card': 'debit_card',
  cheque: 'cheque',
  check: 'cheque',
  direct_debit: 'direct_debit',
  'direct debit': 'direct_debit',
  stripe: 'stripe',
  bpay: 'bpay',
  other: 'other',
};

const STATUS_ALIASES: Record<string, TransactionStatus> = {
  completed: 'completed',
  paid: 'completed',
  pending: 'pending',
  unpaid: 'pending',
  failed: 'failed',
  reversed: 'reversed',
  void: 'reversed',
  refunded: 'refunded',
};

export function validateBulkFileMeta(file: { name: string; size: number; type?: string }): string | null {
  if (!file || !file.name) return 'Please select a spreadsheet file to upload.';
  const ext = '.' + (file.name.split('.').pop()?.toLowerCase() || '');
  if (ext !== '.xlsx' && ext !== '.csv') {
    return 'Unsupported file format. Please upload an Excel (.xlsx) or CSV (.csv) file.';
  }
  if (file.size === 0) {
    return 'The uploaded file is empty.';
  }
  if (file.size > MAX_BULK_TRANSACTION_FILE_SIZE_BYTES) {
    return 'The file exceeds the maximum supported size of 5 MB.';
  }
  return null;
}

export function parseAndValidateBulkTransactionsMatrix(
  matrix: string[][],
  options: {
    properties: AccessiblePropertyOption[];
    categories: CategoryDTO[];
    defaultPropertyId?: string;
  }
): BulkTransactionParseResult {
  const emptyResult = (fileError: string): BulkTransactionParseResult => ({
    success: false,
    fileError,
    headers: [],
    rows: [],
    summary: {
      totalRows: 0,
      validCount: 0,
      invalidCount: 0,
      totalIncome: 0,
      totalExpenses: 0,
    },
  });

  const nonEmptyRows = matrix.filter((row) => row.some((cell) => cell.trim() !== ''));
  if (nonEmptyRows.length === 0) {
    return emptyResult('The uploaded file does not contain any transactions.');
  }

  const rawHeaders = nonEmptyRows[0].map((h) => h.trim().toLowerCase());
  if (rawHeaders.every((h) => !h)) {
    return emptyResult('The CSV file is missing a header row.');
  }

  // Duplicate header check
  const seenHeaders = new Set<string>();
  for (const h of rawHeaders) {
    if (!h) continue;
    if (seenHeaders.has(h)) {
      return emptyResult(`Duplicate column header found: "${h}". Please ensure every column name is unique.`);
    }
    seenHeaders.add(h);
  }

  // Required column check
  const missingLabels: Record<string, string> = {
    transaction_date: 'Transaction Date (transaction_date)',
    transaction_type: 'Transaction Type (transaction_type)',
    category: 'Category (category)',
    amount: 'Amount (amount)',
  };

  for (const reqCol of REQUIRED_CSV_COLUMNS) {
    if (!seenHeaders.has(reqCol)) {
      return emptyResult(`The required ${missingLabels[reqCol] || reqCol} column is missing.`);
    }
  }

  const dataRows = nonEmptyRows.slice(1);
  if (dataRows.length === 0) {
    return emptyResult('The uploaded file does not contain any transactions.');
  }

  if (dataRows.length > MAX_BULK_TRANSACTION_ROWS) {
    return emptyResult(
      `The file contains ${dataRows.length} transactions, which exceeds the maximum limit of ${MAX_BULK_TRANSACTION_ROWS} transactions per import.`
    );
  }

  // Build property lookup maps
  const propertyById = new Map<string, AccessiblePropertyOption>();
  const propertyByCode = new Map<string, AccessiblePropertyOption[]>();
  const propertyByName = new Map<string, AccessiblePropertyOption[]>();

  for (const prop of options.properties) {
    propertyById.set(prop.id.toLowerCase(), prop);
    if (prop.property_id) {
      const codeKey = prop.property_id.trim().toLowerCase();
      propertyByCode.set(codeKey, [...(propertyByCode.get(codeKey) || []), prop]);
    }
    if (prop.name) {
      const nameKey = prop.name.trim().toLowerCase();
      propertyByName.set(nameKey, [...(propertyByName.get(nameKey) || []), prop]);
    }
  }

  // Build category lookup map keyed by `${type}:${name_or_id}`
  const categoryLookup = new Map<string, CategoryDTO>();
  for (const cat of options.categories) {
    if (!cat.is_active) continue;
    categoryLookup.set(`${cat.transaction_type}:${cat.id.toLowerCase()}`, cat);
    categoryLookup.set(`${cat.transaction_type}:${cat.name.trim().toLowerCase()}`, cat);
  }

  const validatedRows: ValidatedBulkTransactionRow[] = [];
  let validCount = 0;
  let invalidCount = 0;
  let totalIncome = 0;
  let totalExpenses = 0;

  for (let i = 0; i < dataRows.length; i++) {
    const cells = dataRows[i];
    const rowNumber = i + 1;
    const raw: Record<string, string> = {};
    for (let c = 0; c < rawHeaders.length; c++) {
      const key = rawHeaders[c];
      if (key) raw[key] = (cells[c] ?? '').trim();
    }

    const errors: string[] = [];

    // 1. Transaction Date
    const dateStr = raw['transaction_date'] || '';
    if (!dateStr) {
      errors.push('Transaction date is required.');
    } else if (!isValidCalendarDate(dateStr)) {
      errors.push('Invalid transaction date (expected YYYY-MM-DD).');
    }

    // 2. Transaction Type
    const rawType = (raw['transaction_type'] || '').toLowerCase();
    let txType: TransactionType | null = null;
    if (!rawType) {
      errors.push('Transaction type is required (income or expense).');
    } else if (rawType === 'income' || rawType === 'expense') {
      txType = rawType;
    } else {
      errors.push(`Invalid transaction type "${raw['transaction_type']}" (must be income or expense).`);
    }

    // 3. Property Reference
    const propRef = raw['property_reference'] || '';
    let resolvedProp: AccessiblePropertyOption | null = null;
    if (!propRef) {
      if (options.defaultPropertyId) {
        resolvedProp = propertyById.get(options.defaultPropertyId.toLowerCase()) || null;
        if (!resolvedProp) {
          errors.push('Selected default property is not accessible.');
        }
      } else {
        errors.push('Property reference is required.');
      }
    } else {
      const key = propRef.toLowerCase();
      if (propertyById.has(key)) {
        resolvedProp = propertyById.get(key)!;
      } else if (propertyByCode.has(key)) {
        const matches = propertyByCode.get(key)!;
        if (matches.length === 1) {
          resolvedProp = matches[0];
        } else {
          errors.push(`Multiple properties share code "${propRef}". Use the property UUID instead.`);
        }
      } else if (propertyByName.has(key)) {
        const matches = propertyByName.get(key)!;
        if (matches.length === 1) {
          resolvedProp = matches[0];
        } else {
          errors.push(`Multiple properties share the name "${propRef}". Use the property code or UUID.`);
        }
      } else {
        errors.push(`Property not found: "${propRef}".`);
      }
    }

    // 4. Category
    const catRef = raw['category'] || '';
    let resolvedCat: CategoryDTO | null = null;
    if (!catRef) {
      errors.push('Category is required.');
    } else if (txType) {
      resolvedCat = categoryLookup.get(`${txType}:${catRef.toLowerCase()}`) || null;
      if (!resolvedCat) {
        errors.push(`Unknown ${txType} category: "${catRef}".`);
      }
    }

    // 5. Amount
    const rawAmount = raw['amount'] || '';
    const parsedAmount = parsePositiveAmount(rawAmount);
    if (!rawAmount) {
      errors.push('Amount is required.');
    } else if (parsedAmount === null) {
      errors.push('Amount must be a valid positive number.');
    }

    // 6. Optional fields
    const rawPaymentMethod = (raw['payment_method'] || '').toLowerCase();
    let paymentMethod: PaymentMethod = 'bank_transfer';
    if (rawPaymentMethod) {
      const mapped = PAYMENT_METHOD_ALIASES[rawPaymentMethod];
      if (mapped && paymentMethodSchema.safeParse(mapped).success) {
        paymentMethod = mapped;
      } else {
        errors.push(`Invalid payment method "${raw['payment_method']}".`);
      }
    }

    const rawStatus = (raw['status'] || '').toLowerCase();
    let status: TransactionStatus = 'completed';
    if (rawStatus) {
      const mappedStatus = STATUS_ALIASES[rawStatus];
      if (mappedStatus) {
        status = mappedStatus;
      } else {
        errors.push(`Invalid status "${raw['status']}".`);
      }
    }

    const description = raw['description'] || '';
    if (description.length > 500) {
      errors.push('Description cannot exceed 500 characters.');
    }

    const reference = raw['reference'] || '';
    if (reference.length > 100) {
      errors.push('Reference cannot exceed 100 characters.');
    }

    const vendorName = raw['vendor_name'] || '';
    if (vendorName.length > 200) {
      errors.push('Vendor name cannot exceed 200 characters.');
    }

    const notes = raw['notes'] || '';
    if (notes.length > 2000) {
      errors.push('Notes cannot exceed 2000 characters.');
    }

    // 7. Image Name & Image URL
    const imageName = raw['image_name'] || '';
    if (imageName.length > 255) {
      errors.push('Image name cannot exceed 255 characters.');
    } else if (/[\r\n\0]/.test(imageName)) {
      errors.push('Image name contains invalid characters.');
    }

    const imageUrl = raw['image_url'] || '';
    if (imageUrl) {
      if (imageUrl.length > 2048) {
        errors.push('Image URL cannot exceed 2048 characters.');
      } else if (!isValidHttpUrl(imageUrl)) {
        errors.push('Image URL is invalid (must be http:// or https://).');
      }
    }

    const isValid = errors.length === 0 && Boolean(txType && resolvedProp && resolvedCat && parsedAmount !== null);

    if (isValid && txType && resolvedProp && resolvedCat && parsedAmount !== null) {
      validCount++;
      if (txType === 'income') totalIncome += parsedAmount;
      else totalExpenses += parsedAmount;
    } else {
      invalidCount++;
    }

    validatedRows.push({
      rowNumber,
      isValid,
      errors,
      transaction_date: dateStr || '—',
      transaction_type: txType || raw['transaction_type'] || '—',
      property_label: resolvedProp?.name || propRef || '—',
      category_label: resolvedCat?.name || catRef || '—',
      description: description || '—',
      amount_display: parsedAmount !== null ? parsedAmount.toFixed(2) : rawAmount || '—',
      image_name: imageName,
      image_url: imageUrl,
      resolved:
        isValid && txType && resolvedProp && resolvedCat && parsedAmount !== null
          ? {
              transaction_date: dateStr,
              transaction_type: txType,
              property_id: resolvedProp.id,
              transaction_category_id: resolvedCat.id,
              amount: parsedAmount,
              description: description || null,
              payment_method: paymentMethod,
              status,
              reference: reference || null,
              vendor_name: vendorName || null,
              notes: notes || null,
              image_name: imageName || null,
              image_url: imageUrl || null,
            }
          : undefined,
    });
  }

  return {
    success: true,
    headers: rawHeaders,
    rows: validatedRows,
    summary: {
      totalRows: validatedRows.length,
      validCount,
      invalidCount,
      totalIncome: Math.round(totalIncome * 100) / 100,
      totalExpenses: Math.round(totalExpenses * 100) / 100,
    },
  };
}

export function parseAndValidateBulkTransactionsCsv(
  csvText: string,
  options: {
    properties: AccessiblePropertyOption[];
    categories: CategoryDTO[];
    defaultPropertyId?: string;
  }
): BulkTransactionParseResult {
  if (!csvText || !csvText.replace(/^\uFEFF/, '').trim()) {
    return {
      success: false,
      fileError: 'The uploaded file does not contain any transactions.',
      headers: [],
      rows: [],
      summary: {
        totalRows: 0,
        validCount: 0,
        invalidCount: 0,
        totalIncome: 0,
        totalExpenses: 0,
      },
    };
  }

  let matrix: string[][];
  try {
    matrix = parseCsvMatrix(csvText);
  } catch (err: any) {
    return {
      success: false,
      fileError: err?.message || 'Unable to read the CSV file. Please verify its formatting.',
      headers: [],
      rows: [],
      summary: {
        totalRows: 0,
        validCount: 0,
        invalidCount: 0,
        totalIncome: 0,
        totalExpenses: 0,
      },
    };
  }

  return parseAndValidateBulkTransactionsMatrix(matrix, options);
}

function csvCell(value: string): string {
  let str = value ?? '';
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

export function generateBulkTransactionTemplateCsv(options?: {
  sampleIncomeCategory?: string;
  sampleExpenseCategory?: string;
}): string {
  const incomeCat = options?.sampleIncomeCategory || 'Rent';
  const expenseCat = options?.sampleExpenseCategory || 'Repairs & Maintenance';

  const sampleRows = [
    [
      '2026-12-01',
      'expense',
      expenseCat,
      'EXAMPLE: Plumbing repair (replace or remove before importing)',
      '150.00',
      'bank_transfer',
      'completed',
      'TXN-001',
      'Apex Plumbing Pty Ltd',
      'Optional notes',
      'plumbing_receipt_001.jpg',
      'https://example.com/receipts/plumbing_receipt_001.jpg',
    ],
    [
      '2026-12-02',
      'income',
      incomeCat,
      'EXAMPLE: Monthly rent payment (replace or remove before importing)',
      '1800.00',
      'bank_transfer',
      'completed',
      'TXN-002',
      '',
      '',
      '',
      '',
    ],
  ];

  const lines = [
    BULK_TRANSACTION_TEMPLATE_HEADERS.map(csvCell).join(','),
    ...sampleRows.map((row) => row.map(csvCell).join(',')),
  ];

  return '\uFEFF' + lines.join('\r\n');
}
