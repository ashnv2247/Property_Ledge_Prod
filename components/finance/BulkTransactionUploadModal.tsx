'use client';

import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  X,
  Upload,
  Download,
  FileSpreadsheet,
  CheckCircle2,
  AlertCircle,
  Trash2,
  RefreshCw,
  ExternalLink,
  HelpCircle,
  ChevronDown,
  ArrowLeft,
  Loader2,
} from 'lucide-react';
import { Button, Select, useToast } from '@/components/admin/ui';
import { getDropdownOptions } from '@/lib/cache/optionsCache';
import { usePropertyContext } from '@/components/property/PropertyContext';
import { CategoryDTO } from '@/modules/finance/domain/types';
import {
  AccessiblePropertyOption,
  BulkTransactionParseResult,
  MAX_BULK_TRANSACTION_ROWS,
  parseAndValidateBulkTransactionsCsv,
  parseAndValidateBulkTransactionsMatrix,
  validateBulkFileMeta,
} from '@/modules/finance/domain/bulk-transaction-import';
import {
  generateBulkTransactionTemplateXlsx,
  parseXlsxToMatrix,
} from '@/modules/finance/domain/bulk-transaction-excel';
import { bulkImportTransactionsAction } from '@/app/actions/finance';
import type { BulkTransactionImportResult } from '@/lib/finance/service';
import { formatCurrency } from '@/lib/format/currency';
import { cn } from '@/lib/utils';

interface BulkTransactionUploadModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess?: () => void;
  defaultPropertyId?: string;
}

type ModalStep = 'UPLOAD' | 'PREVIEW' | 'RESULT';
type RowFilter = 'ALL' | 'VALID' | 'INVALID';

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function truncateUrl(url: string, maxLen = 36): string {
  if (!url) return '';
  if (url.length <= maxLen) return url;
  return `${url.slice(0, maxLen - 3)}...`;
}

export function BulkTransactionUploadModal({
  isOpen,
  onClose,
  onSuccess,
  defaultPropertyId,
}: BulkTransactionUploadModalProps) {
  const { toast } = useToast();
  const { availableProperties, selectedProperty } = usePropertyContext();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const submitLockRef = useRef(false);

  const [step, setStep] = useState<ModalStep>('UPLOAD');
  const [properties, setProperties] = useState<AccessiblePropertyOption[]>([]);
  const [categories, setCategories] = useState<CategoryDTO[]>([]);
  const [selectedDefaultPropertyId, setSelectedDefaultPropertyId] = useState<string>(
    defaultPropertyId || selectedProperty?.propertyId || ''
  );

  // File & Parse State
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [parsedMatrix, setParsedMatrix] = useState<string[][] | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [parseResult, setParseResult] = useState<BulkTransactionParseResult | null>(null);

  // Preview State
  const [rowFilter, setRowFilter] = useState<RowFilter>('ALL');
  const [acknowledgeSkipInvalid, setAcknowledgeSkipInvalid] = useState(false);

  // Import Execution State
  const [isImporting, setIsImporting] = useState(false);
  const [importResult, setImportResult] = useState<BulkTransactionImportResult | null>(null);

  // Load accessible properties and categories when opened
  useEffect(() => {
    if (!isOpen) {
      setStep('UPLOAD');
      setSelectedFile(null);
      setParsedMatrix(null);
      setFileError(null);
      setParseResult(null);
      setRowFilter('ALL');
      setAcknowledgeSkipInvalid(false);
      setIsImporting(false);
      setImportResult(null);
      submitLockRef.current = false;
      return;
    }

    const initialProp = defaultPropertyId || selectedProperty?.propertyId || '';
    setSelectedDefaultPropertyId(initialProp);

    getDropdownOptions().then((opts) => {
      const loadedProps =
        opts.properties && opts.properties.length > 0
          ? opts.properties
          : (availableProperties || []).map((p: any) => ({
              id: p.propertyId || p.id,
              name: p.propertyName || p.name,
              property_id: p.propertyCode || p.property_id || null,
            }));
      setProperties(loadedProps);
      setCategories(opts.categories || []);
      if (!initialProp && loadedProps.length > 0) {
        setSelectedDefaultPropertyId(loadedProps[0].id);
      }
    });
  }, [isOpen, defaultPropertyId, selectedProperty, availableProperties]);

  // Re-parse if user changes default property while on preview
  useEffect(() => {
    if (!parsedMatrix || step !== 'PREVIEW') return;
    const result = parseAndValidateBulkTransactionsMatrix(parsedMatrix, {
      properties,
      categories,
      defaultPropertyId: selectedDefaultPropertyId || undefined,
    });
    setParseResult(result);
    setAcknowledgeSkipInvalid(false);
  }, [selectedDefaultPropertyId, properties, categories, parsedMatrix, step]);

  const incomeCategories = useMemo(
    () => categories.filter((c) => c.is_active && c.transaction_type === 'income'),
    [categories]
  );
  const expenseCategories = useMemo(
    () => categories.filter((c) => c.is_active && c.transaction_type === 'expense'),
    [categories]
  );

  const filteredPreviewRows = useMemo(() => {
    if (!parseResult) return [];
    if (rowFilter === 'VALID') return parseResult.rows.filter((r) => r.isValid);
    if (rowFilter === 'INVALID') return parseResult.rows.filter((r) => !r.isValid);
    return parseResult.rows;
  }, [parseResult, rowFilter]);

  if (!isOpen) return null;

  const handleDownloadTemplate = async () => {
    const buffer = await generateBulkTransactionTemplateXlsx({
      sampleIncomeCategory: incomeCategories[0]?.name || 'Rent',
      sampleExpenseCategory: expenseCategories[0]?.name || 'Repairs & Maintenance',
      properties,
      categories,
    });

    const blob = new Blob([buffer], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', 'propertyledge-transactions-template.xlsx');
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const processFile = async (file: File) => {
    setFileError(null);
    const metaError = validateBulkFileMeta(file);
    if (metaError) {
      setSelectedFile(file);
      setParsedMatrix(null);
      setParseResult(null);
      setFileError(metaError);
      return;
    }

    try {
      const isXlsx = file.name.toLowerCase().endsWith('.xlsx');
      let parsed: BulkTransactionParseResult;
      let matrixForRevalidate: string[][] | null = null;

      if (isXlsx) {
        const buffer = await file.arrayBuffer();
        const matrix = await parseXlsxToMatrix(buffer);
        matrixForRevalidate = matrix;
        parsed = parseAndValidateBulkTransactionsMatrix(matrix, {
          properties,
          categories,
          defaultPropertyId: selectedDefaultPropertyId || undefined,
        });
      } else {
        const text = await file.text();
        parsed = parseAndValidateBulkTransactionsCsv(text, {
          properties,
          categories,
          defaultPropertyId: selectedDefaultPropertyId || undefined,
        });
        if (parsed.success) {
          const { parseCsvMatrix } = await import('@/modules/finance/domain/bulk-transaction-import');
          matrixForRevalidate = parseCsvMatrix(text);
        }
      }

      setSelectedFile(file);
      setParsedMatrix(matrixForRevalidate);

      if (!parsed.success || parsed.fileError) {
        setFileError(parsed.fileError || 'Unable to parse the spreadsheet file.');
        setParseResult(null);
        return;
      }

      setParseResult(parsed);
      setRowFilter(parsed.summary.invalidCount > 0 && parsed.summary.validCount === 0 ? 'INVALID' : 'ALL');
      setAcknowledgeSkipInvalid(false);
      setStep('PREVIEW');
    } catch (err: any) {
      console.error('[BulkTransactionUpload] Failed to process file:', err);
      if (err?.name === 'NotReadableError') {
        setFileError(
          'Could not read the selected file. If it is currently open in Excel, please save and close it, then try again.'
        );
      } else {
        setFileError(
          err?.message
            ? `Could not read the selected file: ${err.message}`
            : 'Could not read the selected file. Please ensure it is a valid Excel (.xlsx) or CSV (.csv) file.'
        );
      }
    }
  };

  const handleFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      void processFile(file);
    }
    e.target.value = '';
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      void processFile(file);
    }
  };

  const handleRemoveFile = () => {
    setSelectedFile(null);
    setParsedMatrix(null);
    setFileError(null);
    setParseResult(null);
    setAcknowledgeSkipInvalid(false);
    setStep('UPLOAD');
  };

  const handleConfirmImport = async () => {
    if (submitLockRef.current || isImporting || !parseResult) return;
    const validRows = parseResult.rows
      .filter((r) => r.isValid && r.resolved)
      .map((r) => ({
        rowNumber: r.rowNumber,
        ...r.resolved!,
      }));

    if (validRows.length === 0) return;
    if (parseResult.summary.invalidCount > 0 && !acknowledgeSkipInvalid) return;

    submitLockRef.current = true;
    setIsImporting(true);

    try {
      const res = await bulkImportTransactionsAction(validRows);
      const totalSkipped = parseResult.summary.invalidCount + (res.skippedCount || 0);
      setImportResult({
        ...res,
        skippedCount: totalSkipped,
      });
      setStep('RESULT');

      if (res.success && res.importedCount > 0) {
        toast({
          title: 'Import completed',
          description: `${res.importedCount} transaction${res.importedCount === 1 ? '' : 's'} imported successfully.`,
          variant: 'success',
        });
        onSuccess?.();
      } else {
        toast({
          title: 'Import unsuccessful',
          description: res.error || 'No transactions were imported.',
          variant: 'destructive',
        });
      }
    } catch (err: any) {
      const msg = err?.message || 'An unexpected network or server error occurred during import.';
      setImportResult({
        success: false,
        importedCount: 0,
        skippedCount: parseResult.summary.totalRows,
        errors: [],
        error: msg,
      });
      setStep('RESULT');
      toast({
        title: 'Import unsuccessful',
        description: msg,
        variant: 'destructive',
      });
    } finally {
      setIsImporting(false);
      submitLockRef.current = false;
    }
  };

  const validCount = parseResult?.summary.validCount || 0;
  const invalidCount = parseResult?.summary.invalidCount || 0;
  const canSubmitImport =
    !isImporting &&
    validCount > 0 &&
    (invalidCount === 0 || acknowledgeSkipInvalid);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/60 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="bulk-upload-modal-title"
    >
      <div
        className="relative w-full max-w-5xl bg-admin-surface border border-admin-border rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[92vh]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-4 px-5 sm:px-6 py-4 border-b border-admin-border bg-admin-surface-subtle">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-[#008F83]/10 text-[#008F83] flex items-center justify-center shrink-0">
              <FileSpreadsheet className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h2
                id="bulk-upload-modal-title"
                className="text-lg font-bold text-admin-foreground truncate"
              >
                Bulk Upload Transactions
              </h2>
              <p className="text-xs sm:text-sm text-admin-muted">
                Upload multiple transactions using our spreadsheet template.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            disabled={isImporting}
            className="p-2 rounded-lg text-admin-muted hover:text-admin-foreground hover:bg-admin-surface transition-colors disabled:opacity-50"
            aria-label="Close bulk upload modal"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 sm:p-6 space-y-5">
          {/* STEP 1: UPLOAD */}
          {step === 'UPLOAD' && (
            <div className="space-y-5">
              {/* Template Download & Simple Instructions */}
              <div className="rounded-xl border border-admin-border bg-admin-surface-subtle/60 p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div className="space-y-2">
                  <p className="text-sm font-semibold text-admin-foreground">
                    How to import transactions
                  </p>
                  <ol className="text-sm text-admin-muted space-y-1 list-decimal list-inside">
                    <li>Download the Excel transaction template (.xlsx).</li>
                    <li>Fill in your transaction details.</li>
                    <li>Upload the completed Excel or CSV file.</li>
                    <li>Review and import your transactions.</li>
                  </ol>
                </div>

                <Button
                  type="button"
                  variant="outline"
                  onClick={handleDownloadTemplate}
                  leftIcon={<Download className="w-4 h-4 text-[#008F83]" />}
                  className="shrink-0 font-semibold border-[#008F83]/40 text-[#008F83] hover:bg-[#008F83]/10"
                >
                  Download Template
                </Button>
              </div>

              {/* Property Selector */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 items-end">
                <Select
                  label="Property"
                  value={selectedDefaultPropertyId}
                  onChange={(e) => setSelectedDefaultPropertyId(e.target.value)}
                  className="bg-admin-surface"
                >
                  {properties.length === 0 && <option value="">No properties available</option>}
                  {properties.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                      {p.property_id ? ` (${p.property_id})` : ''}
                    </option>
                  ))}
                </Select>
                <p className="text-xs text-admin-muted pb-2">
                  All uploaded transactions will be imported under this selected property.
                </p>
              </div>

              {/* Drag and Drop Area */}
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDragging(true);
                }}
                onDragLeave={() => setIsDragging(false)}
                onDrop={handleDrop}
                className={cn(
                  'rounded-2xl border-2 border-dashed p-6 sm:p-8 text-center transition-colors',
                  isDragging
                    ? 'border-[#008F83] bg-[#008F83]/5'
                    : 'border-admin-border bg-admin-surface-subtle/30 hover:border-[#008F83]/60'
                )}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".xlsx,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv"
                  onChange={handleFileInputChange}
                  className="hidden"
                  aria-label="Upload Excel or CSV file"
                />

                <div className="mx-auto w-12 h-12 rounded-xl bg-[#008F83]/10 text-[#008F83] flex items-center justify-center mb-3">
                  <Upload className="w-6 h-6" />
                </div>

                <p className="text-base font-semibold text-admin-foreground">
                  Drag and drop your Excel (.xlsx) or CSV (.csv) file here
                </p>
                <p className="text-sm text-admin-muted mt-1">
                  Accepted formats: <strong>.xlsx</strong>, <strong>.csv</strong> • Max file size: <strong>5 MB</strong> • Max rows:{' '}
                  <strong>{MAX_BULK_TRANSACTION_ROWS.toLocaleString()} transactions</strong>
                </p>

                <div className="mt-4 flex items-center justify-center gap-3">
                  <Button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="font-semibold"
                  >
                    Browse Files
                  </Button>
                </div>
              </div>

              {/* Selected File Info (when error occurred on selected file) */}
              {selectedFile && (
                <div className="rounded-xl border border-admin-border bg-admin-surface p-3.5 flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <FileSpreadsheet className="w-5 h-5 text-[#008F83] shrink-0" />
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-admin-foreground truncate">
                        {selectedFile.name}
                      </p>
                      <p className="text-xs text-admin-muted">
                        {formatFileSize(selectedFile.size)}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => fileInputRef.current?.click()}
                      leftIcon={<RefreshCw className="w-3.5 h-3.5" />}
                    >
                      Replace File
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={handleRemoveFile}
                      leftIcon={<Trash2 className="w-3.5 h-3.5 text-rose-500" />}
                    >
                      Remove
                    </Button>
                  </div>
                </div>
              )}

              {/* File-level Validation Error */}
              {fileError && (
                <div
                  role="alert"
                  className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 flex items-start gap-3 text-sm text-rose-700 dark:text-rose-300"
                >
                  <AlertCircle className="w-5 h-5 shrink-0 mt-0.5" />
                  <div>
                    <p className="font-semibold">Unable to process file</p>
                    <p className="mt-0.5">{fileError}</p>
                  </div>
                </div>
              )}

              {/* Concise Supported Values Reference */}
              <details className="rounded-xl border border-admin-border bg-admin-surface p-4 text-sm">
                <summary className="cursor-pointer font-semibold text-admin-foreground flex items-center justify-between list-none">
                  <span className="inline-flex items-center gap-2">
                    <HelpCircle className="w-4 h-4 text-[#008F83]" />
                    Supported Fields, Properties & Categories
                  </span>
                  <ChevronDown className="w-4 h-4 text-admin-muted" />
                </summary>
                <div className="mt-4 space-y-4 text-xs sm:text-sm text-admin-muted border-t border-admin-border pt-4">
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div>
                      <p className="font-semibold text-admin-foreground mb-1">Required Columns</p>
                      <ul className="space-y-1">
                        <li><code>transaction_date</code> — Format <code>YYYY-MM-DD</code> (e.g. 2026-12-01)</li>
                        <li><code>transaction_type</code> — <code>income</code> or <code>expense</code></li>
                        <li><code>category</code> — Exact active category name</li>
                        <li><code>amount</code> — Positive number (e.g. 150.00)</li>
                      </ul>
                    </div>
                    <div>
                      <p className="font-semibold text-admin-foreground mb-1">Optional Columns</p>
                      <ul className="space-y-1">
                        <li><code>description</code>, <code>reference</code>, <code>vendor_name</code>, <code>notes</code></li>
                        <li><code>payment_method</code> — bank_transfer, card, credit_card, debit_card, cash, cheque, direct_debit, stripe, bpay, other</li>
                        <li><code>status</code> — completed (paid) or pending (unpaid)</li>
                        <li><code>image_name</code> — Original receipt filename (e.g. receipt_001.jpg)</li>
                        <li><code>image_url</code> — Valid <code>http://</code> or <code>https://</code> link</li>
                      </ul>
                    </div>
                  </div>

                  {properties.length > 0 && (
                    <div>
                      <p className="font-semibold text-admin-foreground mb-1">Your Accessible Properties</p>
                      <div className="flex flex-wrap gap-1.5">
                        {properties.map((p) => (
                          <span
                            key={p.id}
                            className="px-2 py-0.5 rounded-md bg-admin-surface-subtle border border-admin-border text-xs text-admin-foreground"
                          >
                            {p.name}
                            {p.property_id ? ` (${p.property_id})` : ''}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div>
                      <p className="font-semibold text-admin-foreground mb-1">Income Categories</p>
                      <p className="text-xs leading-relaxed">
                        {incomeCategories.map((c) => c.name).join(', ') || 'None'}
                      </p>
                    </div>
                    <div>
                      <p className="font-semibold text-admin-foreground mb-1">Expense Categories</p>
                      <p className="text-xs leading-relaxed">
                        {expenseCategories.map((c) => c.name).join(', ') || 'None'}
                      </p>
                    </div>
                  </div>
                </div>
              </details>
            </div>
          )}

          {/* STEP 2: PREVIEW & VALIDATE */}
          {step === 'PREVIEW' && parseResult && (
            <div className="space-y-4">
              {/* Selected File Bar */}
              {selectedFile && (
                <div className="rounded-xl border border-admin-border bg-admin-surface-subtle/50 px-4 py-2.5 flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <FileSpreadsheet className="w-4 h-4 text-[#008F83] shrink-0" />
                    <span className="text-sm font-semibold text-admin-foreground truncate">
                      {selectedFile.name}
                    </span>
                    <span className="text-xs text-admin-muted">
                      ({formatFileSize(selectedFile.size)})
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept=".xlsx,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv"
                      onChange={handleFileInputChange}
                      className="hidden"
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => fileInputRef.current?.click()}
                      disabled={isImporting}
                      leftIcon={<RefreshCw className="w-3.5 h-3.5" />}
                    >
                      Replace File
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={handleRemoveFile}
                      disabled={isImporting}
                      leftIcon={<Trash2 className="w-3.5 h-3.5 text-rose-500" />}
                    >
                      Remove
                    </Button>
                  </div>
                </div>
              )}

              {/* Compact Summary */}
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
                <div className="rounded-xl border border-admin-border bg-admin-surface p-3">
                  <p className="text-xs text-admin-muted font-medium">Total Rows</p>
                  <p className="text-lg font-bold text-admin-foreground mt-0.5">
                    {parseResult.summary.totalRows}
                  </p>
                </div>
                <div className="rounded-xl border border-emerald-500/25 bg-emerald-500/5 p-3">
                  <p className="text-xs text-emerald-700 dark:text-emerald-400 font-medium">Valid</p>
                  <p className="text-lg font-bold text-emerald-600 dark:text-emerald-400 mt-0.5">
                    {validCount}
                  </p>
                </div>
                <div className="rounded-xl border border-rose-500/25 bg-rose-500/5 p-3">
                  <p className="text-xs text-rose-700 dark:text-rose-400 font-medium">Invalid</p>
                  <p className="text-lg font-bold text-rose-600 dark:text-rose-400 mt-0.5">
                    {invalidCount}
                  </p>
                </div>
                <div className="rounded-xl border border-admin-border bg-admin-surface p-3">
                  <p className="text-xs text-admin-muted font-medium">Total Income</p>
                  <p className="text-lg font-bold text-emerald-600 dark:text-emerald-400 mt-0.5">
                    {formatCurrency(parseResult.summary.totalIncome)}
                  </p>
                </div>
                <div className="rounded-xl border border-admin-border bg-admin-surface p-3 col-span-2 sm:col-span-1">
                  <p className="text-xs text-admin-muted font-medium">Total Expenses</p>
                  <p className="text-lg font-bold text-rose-600 dark:text-rose-400 mt-0.5">
                    {formatCurrency(parseResult.summary.totalExpenses)}
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-xs text-admin-muted">
                  Financial totals are calculated from <strong>valid rows only</strong>.
                </p>

                {/* Filter Controls */}
                <div className="flex items-center gap-1.5" role="group" aria-label="Filter preview rows">
                  {(['ALL', 'VALID', 'INVALID'] as const).map((f) => {
                    const count =
                      f === 'ALL'
                        ? parseResult.summary.totalRows
                        : f === 'VALID'
                        ? validCount
                        : invalidCount;
                    return (
                      <button
                        key={f}
                        type="button"
                        onClick={() => setRowFilter(f)}
                        className={cn(
                          'px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors',
                          rowFilter === f
                            ? 'bg-[#008F83] text-white border-[#008F83]'
                            : 'bg-admin-surface text-admin-muted border-admin-border hover:text-admin-foreground'
                        )}
                      >
                        {f === 'ALL' ? 'All' : f === 'VALID' ? 'Valid' : 'Invalid'} ({count})
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Preview Table */}
              <div className="rounded-xl border border-admin-border overflow-hidden bg-admin-surface">
                <div className="overflow-x-auto max-h-[340px] overflow-y-auto">
                  <table className="w-full text-left border-collapse text-xs sm:text-sm">
                    <thead className="sticky top-0 bg-admin-surface-subtle border-b border-admin-border z-10">
                      <tr className="text-[11px] uppercase tracking-wider text-admin-muted font-semibold">
                        <th className="py-2.5 px-3">Row</th>
                        <th className="py-2.5 px-3">Date</th>
                        <th className="py-2.5 px-3">Property</th>
                        <th className="py-2.5 px-3">Type</th>
                        <th className="py-2.5 px-3">Category</th>
                        <th className="py-2.5 px-3">Description</th>
                        <th className="py-2.5 px-3 text-right">Amount</th>
                        <th className="py-2.5 px-3">Image Name</th>
                        <th className="py-2.5 px-3">Image URL</th>
                        <th className="py-2.5 px-3">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-admin-border">
                      {filteredPreviewRows.map((row) => (
                        <tr
                          key={row.rowNumber}
                          className={cn(
                            'align-top',
                            !row.isValid && 'bg-rose-500/5'
                          )}
                        >
                          <td className="py-2.5 px-3 font-mono text-xs text-admin-muted whitespace-nowrap">
                            #{row.rowNumber}
                          </td>
                          <td className="py-2.5 px-3 whitespace-nowrap font-mono text-xs">
                            {row.transaction_date}
                          </td>
                          <td className="py-2.5 px-3 max-w-[150px] truncate" title={row.property_label}>
                            {row.property_label}
                          </td>
                          <td className="py-2.5 px-3 whitespace-nowrap capitalize">
                            {row.transaction_type}
                          </td>
                          <td className="py-2.5 px-3 max-w-[140px] truncate" title={row.category_label}>
                            {row.category_label}
                          </td>
                          <td className="py-2.5 px-3 max-w-[180px] truncate" title={row.description}>
                            {row.description}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono font-semibold whitespace-nowrap">
                            {row.amount_display !== '—' && !isNaN(Number(row.amount_display))
                              ? formatCurrency(Number(row.amount_display))
                              : row.amount_display}
                          </td>
                          <td className="py-2.5 px-3 max-w-[140px] truncate text-xs" title={row.image_name}>
                            {row.image_name || <span className="text-admin-muted">—</span>}
                          </td>
                          <td className="py-2.5 px-3 max-w-[170px] text-xs">
                            {row.image_url ? (
                              row.isValid ? (
                                <a
                                  href={row.image_url}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  title={row.image_url}
                                  className="inline-flex items-center gap-1 text-[#008F83] hover:underline truncate max-w-[160px]"
                                >
                                  <span className="truncate">{truncateUrl(row.image_url, 24)}</span>
                                  <ExternalLink className="w-3 h-3 shrink-0" />
                                </a>
                              ) : (
                                <span className="truncate block text-rose-600" title={row.image_url}>
                                  {truncateUrl(row.image_url, 24)}
                                </span>
                              )
                            ) : (
                              <span className="text-admin-muted">—</span>
                            )}
                          </td>
                          <td className="py-2.5 px-3 min-w-[200px]">
                            {row.isValid ? (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-semibold bg-emerald-500/10 text-emerald-700 dark:text-emerald-400">
                                <CheckCircle2 className="w-3.5 h-3.5" /> Valid
                              </span>
                            ) : (
                              <div className="space-y-1">
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-semibold bg-rose-500/10 text-rose-700 dark:text-rose-400">
                                  <AlertCircle className="w-3.5 h-3.5" /> Invalid
                                </span>
                                <p className="text-xs text-rose-600 dark:text-rose-400 leading-snug">
                                  Row {row.rowNumber}: {row.errors.join(' ')}
                                </p>
                              </div>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Confirmation Policy Banner */}
              {validCount === 0 ? (
                <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-sm text-rose-700 dark:text-rose-300">
                  No valid transactions found. Please correct the errors in your CSV file and upload it again.
                </div>
              ) : invalidCount > 0 ? (
                <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 space-y-2.5 text-sm">
                  <p className="font-semibold text-amber-800 dark:text-amber-300">
                    You are about to import {validCount} transaction{validCount === 1 ? '' : 's'}.{' '}
                    {invalidCount} invalid transaction{invalidCount === 1 ? '' : 's'} will not be imported.
                  </p>
                  <label className="flex items-center gap-2.5 cursor-pointer text-xs sm:text-sm text-admin-foreground">
                    <input
                      type="checkbox"
                      checked={acknowledgeSkipInvalid}
                      onChange={(e) => setAcknowledgeSkipInvalid(e.target.checked)}
                      className="w-4 h-4 rounded border-admin-border accent-[#008F83]"
                    />
                    <span>
                      I confirm importing the {validCount} valid transaction{validCount === 1 ? '' : 's'} and skipping the {invalidCount} invalid row{invalidCount === 1 ? '' : 's'}.
                    </span>
                  </label>
                </div>
              ) : (
                <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-4 text-sm text-emerald-800 dark:text-emerald-300 font-medium">
                  All {validCount} transaction{validCount === 1 ? '' : 's'} passed validation and are ready to import.
                </div>
              )}
            </div>
          )}

          {/* STEP 3: RESULTS */}
          {step === 'RESULT' && importResult && (
            <div className="py-4 space-y-5">
              {importResult.success && importResult.importedCount > 0 ? (
                <div className="rounded-2xl border border-emerald-500/30 bg-emerald-500/5 p-6 text-center space-y-2">
                  <div className="mx-auto w-12 h-12 rounded-full bg-emerald-500/15 text-emerald-600 flex items-center justify-center">
                    <CheckCircle2 className="w-7 h-7" />
                  </div>
                  <h3 className="text-lg font-bold text-admin-foreground">
                    Import completed successfully
                  </h3>
                  <p className="text-sm text-admin-foreground">
                    <strong>{importResult.importedCount}</strong> transaction
                    {importResult.importedCount === 1 ? '' : 's'} imported.
                  </p>
                  {importResult.skippedCount > 0 && (
                    <p className="text-sm text-amber-700 dark:text-amber-400">
                      <strong>{importResult.skippedCount}</strong> transaction
                      {importResult.skippedCount === 1 ? '' : 's'} skipped because of validation errors.
                    </p>
                  )}
                </div>
              ) : (
                <div className="rounded-2xl border border-rose-500/30 bg-rose-500/5 p-6 text-center space-y-2">
                  <div className="mx-auto w-12 h-12 rounded-full bg-rose-500/15 text-rose-600 flex items-center justify-center">
                    <AlertCircle className="w-7 h-7" />
                  </div>
                  <h3 className="text-lg font-bold text-admin-foreground">
                    Import unsuccessful
                  </h3>
                  <p className="text-sm text-admin-muted">
                    {importResult.importedCount > 0
                      ? `${importResult.importedCount} transactions were inserted before an error occurred.`
                      : 'No transactions were imported.'}
                  </p>
                  {importResult.error && (
                    <p className="text-sm text-rose-600 dark:text-rose-400 font-medium pt-1">
                      {importResult.error}
                    </p>
                  )}
                </div>
              )}

              {importResult.errors && importResult.errors.length > 0 && (
                <div className="rounded-xl border border-admin-border bg-admin-surface p-4 space-y-2">
                  <p className="text-xs font-bold uppercase tracking-wider text-admin-muted">
                    Row Details
                  </p>
                  <ul className="text-xs text-rose-600 dark:text-rose-400 space-y-1 max-h-40 overflow-y-auto">
                    {importResult.errors.map((err, idx) => (
                      <li key={idx}>
                        Row {err.rowNumber}: {err.message}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 sm:px-6 py-4 border-t border-admin-border bg-admin-surface-subtle flex flex-wrap items-center justify-between gap-3">
          {step === 'UPLOAD' && (
            <>
              <div />
              <Button type="button" variant="outline" onClick={onClose}>
                Cancel
              </Button>
            </>
          )}

          {step === 'PREVIEW' && (
            <>
              <Button
                type="button"
                variant="outline"
                onClick={() => setStep('UPLOAD')}
                disabled={isImporting}
                leftIcon={<ArrowLeft className="w-4 h-4" />}
              >
                Back
              </Button>
              <div className="flex items-center gap-2.5">
                <Button
                  type="button"
                  variant="outline"
                  onClick={onClose}
                  disabled={isImporting}
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  onClick={handleConfirmImport}
                  disabled={!canSubmitImport}
                  loading={isImporting}
                  className="font-semibold"
                >
                  {isImporting ? (
                    <span className="inline-flex items-center gap-2">
                      <Loader2 className="w-4 h-4 animate-spin" /> Importing...
                    </span>
                  ) : (
                    `Import ${validCount} Transaction${validCount === 1 ? '' : 's'}`
                  )}
                </Button>
              </div>
            </>
          )}

          {step === 'RESULT' && (
            <>
              <Button
                type="button"
                variant="outline"
                onClick={handleRemoveFile}
                leftIcon={<Upload className="w-4 h-4" />}
              >
                Upload Another File
              </Button>
              <Button type="button" onClick={onClose} className="font-semibold">
                View Transactions
              </Button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
