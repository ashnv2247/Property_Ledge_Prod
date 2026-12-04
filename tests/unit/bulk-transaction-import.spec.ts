import { test, expect } from '@playwright/test';
import {
  BULK_TRANSACTION_TEMPLATE_HEADERS,
  MAX_BULK_TRANSACTION_FILE_SIZE_BYTES,
  MAX_BULK_TRANSACTION_ROWS,
  generateBulkTransactionTemplateCsv,
  parseAndValidateBulkTransactionsCsv,
  parseAndValidateBulkTransactionsMatrix,
  parseCsvMatrix,
  validateBulkFileMeta,
} from '@/modules/finance/domain/bulk-transaction-import';
import {
  generateBulkTransactionTemplateXlsx,
  parseXlsxToMatrix,
} from '@/modules/finance/domain/bulk-transaction-excel';
import { createTransactionSchema } from '@/modules/finance/domain/validation';
import { CategoryDTO } from '@/modules/finance/domain/types';

const TEST_PROPERTIES = [
  { id: '11111111-1111-4111-8111-111111111111', name: '100 St Georges Terrace', property_id: 'PROP-001' },
  { id: '22222222-2222-4222-8222-222222222222', name: '42 Harbour View', property_id: 'PROP-002' },
];

const TEST_CATEGORIES: CategoryDTO[] = [
  {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    transaction_type: 'income',
    name: 'Rent',
    description: null,
    is_active: true,
    created_at: '',
    updated_at: '',
  },
  {
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    transaction_type: 'expense',
    name: 'Repairs & Maintenance',
    description: null,
    is_active: true,
    created_at: '',
    updated_at: '',
  },
  {
    id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    transaction_type: 'expense',
    name: 'Utilities',
    description: null,
    is_active: true,
    created_at: '',
    updated_at: '',
  },
];

test.describe('Bulk Transaction Upload — Parsing & Validation', () => {
  test('validates file extension, empty file, and 5 MB limit', () => {
    expect(validateBulkFileMeta({ name: 'tx.txt', size: 100 })).toContain('Unsupported file format');
    expect(validateBulkFileMeta({ name: 'tx.csv', size: 0 })).toContain('empty');
    expect(validateBulkFileMeta({ name: 'tx.csv', size: MAX_BULK_TRANSACTION_FILE_SIZE_BYTES + 1 })).toContain('5 MB');
    expect(validateBulkFileMeta({ name: 'tx.csv', size: 1024 })).toBeNull();
    expect(validateBulkFileMeta({ name: 'tx.xlsx', size: 1024 })).toBeNull();
  });

  test('parses RFC-4180 CSV with BOM, quoted commas, escaped quotes, and unicode', () => {
    const csv =
      '\uFEFFtransaction_date,transaction_type,property_reference,category,description,amount,image_name,image_url\r\n' +
      '2026-12-01,expense,PROP-001,Repairs & Maintenance,"Plumbing, pipe ""fix"" — café",150.50,receipt_001.jpg,https://example.com/r1.jpg\r\n';
    const matrix = parseCsvMatrix(csv);
    expect(matrix).toHaveLength(2);
    expect(matrix[0][0]).toBe('transaction_date');
    expect(matrix[1][4]).toBe('Plumbing, pipe "fix" — café');
  });

  test('rejects empty CSV, missing required columns, duplicate headers, and > 1000 rows', () => {
    expect(
      parseAndValidateBulkTransactionsCsv('', { properties: TEST_PROPERTIES, categories: TEST_CATEGORIES }).fileError
    ).toContain('does not contain any transactions');

    expect(
      parseAndValidateBulkTransactionsCsv(
        'transaction_date,transaction_type,category\n2026-12-01,expense,Utilities',
        { properties: TEST_PROPERTIES, categories: TEST_CATEGORIES }
      ).fileError
    ).toContain('Amount');

    expect(
      parseAndValidateBulkTransactionsCsv(
        'transaction_date,transaction_date,transaction_type,category,amount\n2026-12-01,2026-12-01,expense,Utilities,10',
        { properties: TEST_PROPERTIES, categories: TEST_CATEGORIES }
      ).fileError
    ).toContain('Duplicate column header');

    const tooManyRows = [
      'transaction_date,transaction_type,property_reference,category,amount',
      ...Array.from({ length: MAX_BULK_TRANSACTION_ROWS + 1 }, () => '2026-12-01,expense,PROP-001,Utilities,10.00'),
    ].join('\n');
    expect(
      parseAndValidateBulkTransactionsCsv(tooManyRows, { properties: TEST_PROPERTIES, categories: TEST_CATEGORIES }).fileError
    ).toContain('1000');
  });

  test('validates mixed valid/invalid rows and computes totals from valid rows only', () => {
    const csv = [
      'transaction_date,transaction_type,property_reference,category,description,amount,image_name,image_url',
      '2026-12-01,income,100 St Georges Terrace,Rent,December rent,"$1,800.00",,',
      '2026-12-02,expense,PROP-002,Utilities,Electricity bill,120.50,bill.png,https://example.com/bill.png',
      '2026-02-30,expense,PROP-001,Utilities,Bad calendar date,50.00,,',
      '2026-12-03,expense,UNKNOWN-PROP,Utilities,Unknown property,90.00,,',
      '2026-12-04,expense,PROP-001,NonExistentCat,Unknown category,40.00,,',
      '2026-12-05,expense,PROP-001,Utilities,Negative amount,-25.00,,',
      '2026-12-06,expense,PROP-001,Utilities,XSS URL,30.00,x.jpg,javascript:alert(1)',
    ].join('\n');

    const res = parseAndValidateBulkTransactionsCsv(csv, {
      properties: TEST_PROPERTIES,
      categories: TEST_CATEGORIES,
    });

    expect(res.success).toBe(true);
    expect(res.summary.totalRows).toBe(7);
    expect(res.summary.validCount).toBe(2);
    expect(res.summary.invalidCount).toBe(5);
    expect(res.summary.totalIncome).toBe(1800);
    expect(res.summary.totalExpenses).toBe(120.5);

    expect(res.rows[2].errors[0]).toContain('Invalid transaction date');
    expect(res.rows[3].errors[0]).toContain('Property not found');
    expect(res.rows[4].errors[0]).toContain('Unknown expense category');
    expect(res.rows[5].errors[0]).toContain('Amount must be a valid positive number');
    expect(res.rows[6].errors[0]).toContain('Image URL is invalid');
  });

  test('rejects ambiguous duplicate property names instead of silently picking one', () => {
    const duplicateProps = [
      { id: '11111111-1111-4111-8111-111111111111', name: 'Duplex Unit', property_id: 'P-1' },
      { id: '22222222-2222-4222-8222-222222222222', name: 'Duplex Unit', property_id: 'P-2' },
    ];
    const csv = 'transaction_date,transaction_type,property_reference,category,amount\n2026-12-01,expense,Duplex Unit,Utilities,50.00';
    const res = parseAndValidateBulkTransactionsCsv(csv, {
      properties: duplicateProps,
      categories: TEST_CATEGORIES,
    });
    expect(res.rows[0].isValid).toBe(false);
    expect(res.rows[0].errors[0]).toContain('Multiple properties share the name');
  });

  test('supports all 4 image_name and image_url combinations and schema validation', () => {
    const csv = [
      'transaction_date,transaction_type,property_reference,category,amount,image_name,image_url',
      '2026-12-01,expense,PROP-001,Utilities,10.00,only_name.jpg,',
      '2026-12-02,expense,PROP-001,Utilities,20.00,,https://example.com/only_url.png',
      '2026-12-03,expense,PROP-001,Utilities,30.00,both.pdf,https://example.com/both.pdf',
      '2026-12-04,expense,PROP-001,Utilities,40.00,,',
    ].join('\n');

    const res = parseAndValidateBulkTransactionsCsv(csv, {
      properties: TEST_PROPERTIES,
      categories: TEST_CATEGORIES,
    });
    expect(res.summary.validCount).toBe(4);
    expect(res.rows[0].resolved?.image_name).toBe('only_name.jpg');
    expect(res.rows[0].resolved?.image_url).toBeNull();
    expect(res.rows[1].resolved?.image_name).toBeNull();
    expect(res.rows[1].resolved?.image_url).toBe('https://example.com/only_url.png');
    expect(res.rows[2].resolved?.image_name).toBe('both.pdf');
    expect(res.rows[2].resolved?.image_url).toBe('https://example.com/both.pdf');
    expect(res.rows[3].resolved?.image_name).toBeNull();
    expect(res.rows[3].resolved?.image_url).toBeNull();

    // Direct Zod schema rejection of javascript: URL
    const bad = createTransactionSchema.safeParse({
      amount: 10,
      transaction_type: 'expense',
      transaction_category_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      transaction_date: '2026-12-01',
      property_id: '11111111-1111-4111-8111-111111111111',
      image_url: 'javascript:alert(1)',
    });
    expect(bad.success).toBe(false);
  });

  test('generates downloadable CSV template with all required headers and image columns', () => {
    const template = generateBulkTransactionTemplateCsv();
    const matrix = parseCsvMatrix(template);
    expect(matrix[0]).toEqual([...BULK_TRANSACTION_TEMPLATE_HEADERS]);
    expect(matrix[0]).toContain('image_name');
    expect(matrix[0]).toContain('image_url');
    expect(matrix.length).toBeGreaterThanOrEqual(3);
  });

  test('generates and parses downloadable Excel (.xlsx) template cleanly without property column', async () => {
    const buffer = await generateBulkTransactionTemplateXlsx({
      properties: TEST_PROPERTIES,
      categories: TEST_CATEGORIES,
    });
    const matrix = await parseXlsxToMatrix(buffer);
    expect(matrix[0]).toEqual([...BULK_TRANSACTION_TEMPLATE_HEADERS]);
    expect(matrix[0]).not.toContain('property_reference');
    expect(matrix.length).toBeGreaterThanOrEqual(3);

    const parsed = parseAndValidateBulkTransactionsMatrix(matrix, {
      properties: TEST_PROPERTIES,
      categories: TEST_CATEGORIES,
      defaultPropertyId: TEST_PROPERTIES[0].id,
    });
    expect(parsed.success).toBe(true);
    expect(parsed.summary.validCount).toBe(2);
    expect(parsed.rows[0].resolved?.property_id).toBe(TEST_PROPERTIES[0].id);
    expect(parsed.rows[0].resolved?.image_name).toBe('plumbing_receipt_001.jpg');
    expect(parsed.rows[0].resolved?.image_url).toBe('https://example.com/receipts/plumbing_receipt_001.jpg');
  });

  test('parses custom Excel (.xlsx) workbook with Sheet1, Date objects, rich text, formulas, and hyperlinks', async () => {
    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Sheet1');
    ws.addRow([...BULK_TRANSACTION_TEMPLATE_HEADERS]);
    ws.addRow([
      new Date(Date.UTC(2026, 11, 4)),
      'expense',
      'Repairs & Maintenance',
      { richText: [{ text: 'Custom Excel Repair' }] },
      { formula: '100+25', result: 125 },
      'bank_transfer',
      'completed',
      'XLS-100',
      'Bob Builder',
      '',
      'receipt.jpg',
      { text: 'https://example.com/r.jpg', hyperlink: 'https://example.com/r.jpg' },
    ]);
    const buf = await wb.xlsx.writeBuffer();
    const view = new Uint8Array(buf);
    const ab = view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength);

    const matrix = await parseXlsxToMatrix(ab);
    expect(matrix.length).toBe(2);
    const parsed = parseAndValidateBulkTransactionsMatrix(matrix, {
      properties: TEST_PROPERTIES,
      categories: TEST_CATEGORIES,
      defaultPropertyId: TEST_PROPERTIES[0].id,
    });
    expect(parsed.success).toBe(true);
    expect(parsed.summary.validCount).toBe(1);
    expect(parsed.rows[0].resolved?.transaction_date).toBe('2026-12-04');
    expect(parsed.rows[0].resolved?.amount).toBe(125);
    expect(parsed.rows[0].resolved?.description).toBe('Custom Excel Repair');
    expect(parsed.rows[0].resolved?.image_url).toBe('https://example.com/r.jpg');
  });

  test('rejects legacy .xls and invalid non-xlsx buffers with descriptive errors', async () => {
    const xlsBytes = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1]).buffer;
    await expect(parseXlsxToMatrix(xlsBytes)).rejects.toThrow(/legacy \.xls/i);

    const emptyBytes = new ArrayBuffer(0);
    await expect(parseXlsxToMatrix(emptyBytes)).rejects.toThrow(/empty/i);

    const csvBytes = new TextEncoder().encode('a,b,c\n1,2,3').buffer;
    await expect(parseXlsxToMatrix(csvBytes)).rejects.toThrow(/not a valid \.xlsx/i);
  });
});
