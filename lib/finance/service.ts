import { createClient, createAdminClient } from '@/lib/supabase/server';
import { serverCache } from '@/lib/cache/server-cache';
import { requestCache } from '@/lib/cache/request-cache';
import {
  CategoryDTO,
  TransactionDTO,
  LedgerEntryDTO,
  FinancialSummaryDTO,
  CreateTransactionInput,
  UpdateTransactionInput,
  TransactionFilterParams,
  TransactionType,
} from '@/modules/finance/domain/types';
import {
  calculateLedger,
  calculateFinancialSummary,
  isIncome,
  isExpense,
} from '@/modules/finance/domain/calculations';
import {
  assertPropertyWorkspaceMatch,
  createTransactionSchema,
  updateTransactionSchema,
} from '@/modules/finance/domain/validation';

/**
 * Fetch all active financial categories (or filtered by income/expense)
 */
export async function getCategories(type?: TransactionType): Promise<CategoryDTO[]> {
  const cacheKey = `global:categories:${type || 'all'}`;
  const cached = serverCache.get<CategoryDTO[]>(cacheKey);
  if (cached) {
    return cached;
  }

  const supabase = await createClient();
  let query = supabase
    .from('categories')
    .select('id, transaction_type, name, description, is_active, category_group_id, default_tax_classification_id, created_at, updated_at')
    .eq('is_active', true)
    .order('name', { ascending: true });

  if (type) {
    query = query.eq('transaction_type', type);
  }

  const { data, error } = await query;
  if (error) {
    console.error('Error fetching categories:', error);
    throw new Error(`Failed to fetch categories: ${error.message}`);
  }

  const result = (data || []) as CategoryDTO[];
  serverCache.set(cacheKey, result, 120_000);
  return result;
}

/**
 * Fetch transactions with joined relations and filtering
 */
export async function getTransactions(
  filters: TransactionFilterParams = {}
): Promise<TransactionDTO[]> {
  const isCacheable =
    Boolean(filters.workspace_id) &&
    !filters.search_query &&
    !filters.start_date &&
    !filters.end_date &&
    !filters.offset &&
    !filters.transaction_category_id &&
    !filters.payment_method &&
    !filters.tenant_id &&
    !filters.lease_id &&
    !filters.invoice_id;
  const cacheKey = isCacheable
    ? `workspace:${filters.workspace_id}:transactions:${filters.property_id || 'all'}:${filters.transaction_type || 'all'}:${filters.status || 'all'}:${filters.limit || 100}`
    : null;

  if (cacheKey) {
    const cached = requestCache.get<TransactionDTO[]>(cacheKey);
    if (cached) return cached;
  }

  const supabase = await createClient();

  let query = supabase
    .from('transactions')
    .select(`
      id,
      amount,
      transaction_type,
      transaction_category_id,
      transaction_date,
      payment_method,
      description,
      reference,
      vendor_name,
      notes,
      status,
      tenant_id,
      lease_id,
      invoice_id,
      property_id,
      workspace_id,
      created_by,
      created_at,
      updated_at,
      gst_inclusive,
      gst_amount,
      tax_classification_id,
      image_name,
      image_url,
      category:categories(
        id,
        transaction_type,
        name,
        description,
        is_active,
        category_group_id,
        created_at,
        updated_at
      ),
      tax_classification:tax_classifications(id, name, bas_code, description, is_active),
      property:properties(id, name, address_line_1, city, state, gst_enabled),
      tenant:tenants(id, first_name, last_name, email),
      lease:leases(id, start_date, end_date, rent_amount, status),
      invoice:invoices(id, invoice_number, total_amount)
    `)
    .order('transaction_date', { ascending: false })
    .order('created_at', { ascending: false });

  if (filters.workspace_id) {
    query = query.eq('workspace_id', filters.workspace_id);
  }
  if (filters.property_id) {
    query = query.eq('property_id', filters.property_id);
  }
  if (filters.transaction_type && filters.transaction_type !== 'all') {
    query = query.eq('transaction_type', filters.transaction_type);
  }
  if (filters.transaction_category_id) {
    query = query.eq('transaction_category_id', filters.transaction_category_id);
  }
  if (filters.status && filters.status !== 'all') {
    query = query.eq('status', filters.status);
  }
  if (filters.payment_method) {
    query = query.eq('payment_method', filters.payment_method);
  }
  if (filters.tenant_id) {
    query = query.eq('tenant_id', filters.tenant_id);
  }
  if (filters.lease_id) {
    query = query.eq('lease_id', filters.lease_id);
  }
  if (filters.invoice_id) {
    query = query.eq('invoice_id', filters.invoice_id);
  }
  if (filters.start_date) {
    query = query.gte('transaction_date', filters.start_date);
  }
  if (filters.end_date) {
    query = query.lte('transaction_date', filters.end_date);
  }
  if (filters.search_query && filters.search_query.trim()) {
    const q = filters.search_query.trim();
    query = query.or(`description.ilike.%${q}%,reference.ilike.%${q}%,vendor_name.ilike.%${q}%`);
  }
  if (filters.offset) {
    query = query.range(filters.offset, filters.offset + (filters.limit || 100) - 1);
  } else {
    query = query.limit(filters.limit || 100);
  }

  const { data, error } = await query;
  if (error) {
    // Graceful fallback if image_name/image_url migration has not yet been applied
    if (error.code === '42703' || error.message?.includes('image_name') || error.message?.includes('image_url')) {
      let fallbackQuery = supabase
        .from('transactions')
        .select(`
          id,
          amount,
          transaction_type,
          transaction_category_id,
          transaction_date,
          payment_method,
          description,
          reference,
          vendor_name,
          notes,
          status,
          tenant_id,
          lease_id,
          invoice_id,
          property_id,
          workspace_id,
          created_by,
          created_at,
          updated_at,
          gst_inclusive,
          gst_amount,
          tax_classification_id,
          category:categories(id, transaction_type, name, description, is_active, category_group_id, created_at, updated_at),
          tax_classification:tax_classifications(id, name, bas_code, description, is_active),
          property:properties(id, name, address_line_1, city, state, gst_enabled),
          tenant:tenants(id, first_name, last_name, email),
          lease:leases(id, start_date, end_date, rent_amount, status),
          invoice:invoices(id, invoice_number, total_amount)
        `)
        .order('transaction_date', { ascending: false })
        .order('created_at', { ascending: false });
      if (filters.workspace_id) fallbackQuery = fallbackQuery.eq('workspace_id', filters.workspace_id);
      if (filters.property_id) fallbackQuery = fallbackQuery.eq('property_id', filters.property_id);
      if (filters.transaction_type && filters.transaction_type !== 'all') fallbackQuery = fallbackQuery.eq('transaction_type', filters.transaction_type);
      if (filters.transaction_category_id) fallbackQuery = fallbackQuery.eq('transaction_category_id', filters.transaction_category_id);
      if (filters.status && filters.status !== 'all') fallbackQuery = fallbackQuery.eq('status', filters.status);
      if (filters.payment_method) fallbackQuery = fallbackQuery.eq('payment_method', filters.payment_method);
      if (filters.tenant_id) fallbackQuery = fallbackQuery.eq('tenant_id', filters.tenant_id);
      if (filters.lease_id) fallbackQuery = fallbackQuery.eq('lease_id', filters.lease_id);
      if (filters.invoice_id) fallbackQuery = fallbackQuery.eq('invoice_id', filters.invoice_id);
      if (filters.start_date) fallbackQuery = fallbackQuery.gte('transaction_date', filters.start_date);
      if (filters.end_date) fallbackQuery = fallbackQuery.lte('transaction_date', filters.end_date);
      if (filters.search_query && filters.search_query.trim()) {
        const q = filters.search_query.trim();
        fallbackQuery = fallbackQuery.or(`description.ilike.%${q}%,reference.ilike.%${q}%,vendor_name.ilike.%${q}%`);
      }
      if (filters.offset) fallbackQuery = fallbackQuery.range(filters.offset, filters.offset + (filters.limit || 100) - 1);
      else fallbackQuery = fallbackQuery.limit(filters.limit || 100);

      const fb = await fallbackQuery;
      if (fb.error) throw new Error(`Failed to fetch transactions: ${fb.error.message}`);
      const fbResult = (fb.data || []) as unknown as TransactionDTO[];
      if (cacheKey) requestCache.set(cacheKey, fbResult, 30_000);
      return fbResult;
    }
    console.error('Error fetching transactions:', error);
    throw new Error(`Failed to fetch transactions: ${error.message}`);
  }

  const result = (data || []) as unknown as TransactionDTO[];
  if (cacheKey) {
    requestCache.set(cacheKey, result, 30_000);
  }
  return result;
}

/**
 * Get a single transaction by ID
 */
export async function getTransactionById(id: string): Promise<TransactionDTO | null> {
  const supabase = await createClient();

  const { data, error } = await supabase
    .from('transactions')
    .select(`
      id,
      amount,
      transaction_type,
      transaction_category_id,
      transaction_date,
      payment_method,
      description,
      reference,
      vendor_name,
      notes,
      status,
      tenant_id,
      lease_id,
      invoice_id,
      property_id,
      workspace_id,
      created_by,
      created_at,
      updated_at,
      gst_inclusive,
      gst_amount,
      tax_classification_id,
      image_name,
      image_url,
      category:categories(
        id,
        transaction_type,
        name,
        description,
        is_active,
        category_group_id,
        created_at,
        updated_at
      ),
      tax_classification:tax_classifications(id, name, bas_code, description, is_active),
      property:properties(id, name, address_line_1, city, state, gst_enabled),
      tenant:tenants(id, first_name, last_name, email),
      lease:leases(id, start_date, end_date, rent_amount, status),
      invoice:invoices(id, invoice_number, total_amount)
    `)
    .eq('id', id)
    .single();

  if (error) {
    if (error.code === 'PGRST116') return null;
    if (error.code === '42703' || error.message?.includes('image_name') || error.message?.includes('image_url')) {
      const fb = await supabase
        .from('transactions')
        .select(`
          id, amount, transaction_type, transaction_category_id, transaction_date,
          payment_method, description, reference, vendor_name, notes, status,
          tenant_id, lease_id, invoice_id, property_id, workspace_id, created_by,
          created_at, updated_at, gst_inclusive, gst_amount, tax_classification_id,
          category:categories(id, transaction_type, name, description, is_active, category_group_id, created_at, updated_at),
          tax_classification:tax_classifications(id, name, bas_code, description, is_active),
          property:properties(id, name, address_line_1, city, state, gst_enabled),
          tenant:tenants(id, first_name, last_name, email),
          lease:leases(id, start_date, end_date, rent_amount, status),
          invoice:invoices(id, invoice_number, total_amount)
        `)
        .eq('id', id)
        .single();
      if (fb.error) {
        if (fb.error.code === 'PGRST116') return null;
        throw new Error(`Failed to get transaction: ${fb.error.message}`);
      }
      return fb.data as unknown as TransactionDTO;
    }
    throw new Error(`Failed to get transaction: ${error.message}`);
  }

  return data as unknown as TransactionDTO;
}

/**
 * Create a new transaction with strict consistency and validation
 */
export async function createTransaction(
  input: CreateTransactionInput,
  userId?: string
): Promise<TransactionDTO> {
  const validated = createTransactionSchema.parse(input);
  const supabase = await createClient();

  // 1 & 2. Verify Category and Resolve Workspace ID from Property in parallel
  const [{ data: catData, error: catError }, { data: propData, error: propError }] = await Promise.all([
    supabase
      .from('categories')
      .select('id, transaction_type, name, is_active')
      .eq('id', validated.transaction_category_id)
      .single(),
    supabase
      .from('properties')
      .select('id, workspace_id')
      .eq('id', validated.property_id)
      .single(),
  ]);

  const category = catData as { id: string; transaction_type: string; name: string; is_active: boolean } | null;

  if (catError || !category) {
    throw new Error('Selected transaction category was not found.');
  }

  if (category.transaction_type !== validated.transaction_type) {
    throw new Error(
      `Category "${category.name}" is an ${category.transaction_type} category and cannot be used with a ${validated.transaction_type} transaction.`
    );
  }

  if (!category.is_active) {
    throw new Error(`Category "${category.name}" is inactive.`);
  }

  const property = propData as { id: string; workspace_id: string } | null;
  if (propError || !property) {
    throw new Error('Associated property was not found.');
  }
  const workspaceId = property.workspace_id;
  if (validated.workspace_id) assertPropertyWorkspaceMatch(validated.workspace_id, workspaceId);

  // 3. If lease_id is provided, verify it exists and belongs to the selected property
  if (validated.lease_id) {
    const { data: leaseData, error: leaseError } = await supabase
      .from('leases')
      .select('id, property_id')
      .eq('id', validated.lease_id)
      .maybeSingle();

    const lease = leaseData as { id: string; property_id: string } | null;

    if (leaseError || !lease) {
      throw new Error('Selected lease was not found.');
    }

    if (lease.property_id !== validated.property_id) {
      throw new Error('Selected lease does not belong to the selected property.');
    }
  }

  // 4. Insert transaction
  const insertPayload = {
    amount: validated.amount,
    transaction_type: validated.transaction_type,
    transaction_category_id: validated.transaction_category_id,
    transaction_date: validated.transaction_date,
    property_id: validated.property_id,
    workspace_id: workspaceId,
    payment_method: validated.payment_method || null,
    description: validated.description || null,
    reference: validated.reference || null,
    vendor_name: validated.vendor_name || null,
    notes: validated.notes || null,
    status: validated.status || 'completed',
    tenant_id: validated.tenant_id || null,
    lease_id: validated.lease_id || null,
    invoice_id: validated.invoice_id || null,
    created_by: userId || null,
    gst_inclusive: validated.gst_inclusive || false,
    gst_amount: validated.gst_amount || 0,
    tax_classification_id: validated.tax_classification_id || null,
    receipt_url: validated.receipt_url || null,
    receipt_blob_path: validated.receipt_blob_path || null,
    receipt_file_name: validated.receipt_file_name || null,
    receipt_file_size: validated.receipt_file_size || null,
    receipt_mime_type: validated.receipt_mime_type || null,
    receipt_uploaded_at: validated.receipt_uploaded_at || null,
    ...(validated.image_name ? { image_name: validated.image_name } : {}),
    ...(validated.image_url ? { image_url: validated.image_url } : {}),
  };

  const { data: insertData, error } = await supabase
    .from('transactions')
    .insert(insertPayload as never)
    .select('id')
    .single();

  if (error || !insertData) {
    console.error('Error inserting transaction:', error);
    throw new Error(`Failed to create transaction: ${error?.message || 'Unknown error'}`);
  }

  const insertedId = (insertData as { id: string }).id;

  // 5. If linked to an invoice on income transaction, update invoice balance & status
  if (validated.invoice_id && validated.transaction_type === 'income') {
    try {
      const { data: invData } = await supabase
        .from('invoices')
        .select('id, total_amount, balance_due, status')
        .eq('id', validated.invoice_id)
        .maybeSingle();

      if (invData) {
        const invoiceRow = invData as { id: string; total_amount: number; balance_due?: number; status: string };
        const currentBalance = invoiceRow.balance_due !== undefined && invoiceRow.balance_due !== null
          ? Number(invoiceRow.balance_due)
          : Number(invoiceRow.total_amount);
        const newBalance = Math.max(0, currentBalance - validated.amount);
        const newStatus = newBalance <= 0.001 ? 'paid' : 'partially_paid';

        await supabase
          .from('invoices')
          .update({
            balance_due: newBalance,
            status: newStatus,
            paid_at: newStatus === 'paid' ? new Date().toISOString() : undefined,
          } as never)
          .eq('id', validated.invoice_id);
      }
    } catch (invErr) {
      console.warn('Could not update linked invoice balance:', invErr);
    }
  }

  // Log activity
  try {
    const adminClient = await createAdminClient();
    await adminClient.from('activity_logs').insert({
      workspace_id: workspaceId,
      property_id: validated.property_id,
      actor_id: userId || null,
      action: 'transaction_created',
      entity_type: 'transaction',
      entity_id: insertedId,
      metadata: {
        amount: validated.amount,
        type: validated.transaction_type,
        category: category.name,
      },
    } as never);
  } catch (logErr) {
    console.warn('Could not write to activity log:', logErr);
  }

  serverCache.invalidateWorkspace(workspaceId);
  const createdTx = await getTransactionById(insertedId);
  if (!createdTx) throw new Error('Transaction was created but could not be loaded.');
  return createdTx;
}

/**
 * Update an existing transaction
 */
export async function updateTransaction(
  id: string,
  input: UpdateTransactionInput,
  userId?: string
): Promise<TransactionDTO> {
  const validated = updateTransactionSchema.parse(input);
  const supabase = await createClient();

  // Fetch current record
  const current = await getTransactionById(id);
  if (!current) throw new Error('Transaction not found.');

  const effectiveType = validated.transaction_type || current.transaction_type;
  const effectiveCatId = validated.transaction_category_id || current.transaction_category_id;

  // Validate category type consistency
  if (validated.transaction_type || validated.transaction_category_id) {
    const { data: catData, error: catError } = await supabase
      .from('categories')
      .select('id, transaction_type, name')
      .eq('id', effectiveCatId)
      .single();

    const category = catData as { id: string; transaction_type: string; name: string } | null;

    if (catError || !category) {
      throw new Error('Selected transaction category was not found.');
    }

    if (category.transaction_type !== effectiveType) {
      throw new Error(
        `Category "${category.name}" is an ${category.transaction_type} category and cannot be used with a ${effectiveType} transaction.`
      );
    }
  }

  // Validate lease consistency if lease_id is being set or property_id is updated
  const effectivePropertyId = validated.property_id || current.property_id;
  const effectiveLeaseId = validated.lease_id !== undefined ? validated.lease_id : current.lease_id;

  if (effectiveLeaseId) {
    const { data: leaseData, error: leaseError } = await supabase
      .from('leases')
      .select('id, property_id')
      .eq('id', effectiveLeaseId)
      .maybeSingle();

    const lease = leaseData as { id: string; property_id: string } | null;

    if (leaseError || !lease) {
      throw new Error('Selected lease was not found.');
    }

    if (lease.property_id !== effectivePropertyId) {
      throw new Error('Selected lease does not belong to the selected property.');
    }
  }

  const updatePayload: Record<string, unknown> = {};
  if (validated.amount !== undefined) updatePayload.amount = validated.amount;
  if (validated.transaction_type !== undefined) updatePayload.transaction_type = validated.transaction_type;
  if (validated.transaction_category_id !== undefined) updatePayload.transaction_category_id = validated.transaction_category_id;
  if (validated.transaction_date !== undefined) updatePayload.transaction_date = validated.transaction_date;
  if (validated.property_id !== undefined) updatePayload.property_id = validated.property_id;
  if (validated.payment_method !== undefined) updatePayload.payment_method = validated.payment_method;
  if (validated.description !== undefined) updatePayload.description = validated.description;
  if (validated.reference !== undefined) updatePayload.reference = validated.reference;
  if (validated.vendor_name !== undefined) updatePayload.vendor_name = validated.vendor_name;
  if (validated.notes !== undefined) updatePayload.notes = validated.notes;
  if (validated.status !== undefined) updatePayload.status = validated.status;
  if (validated.tenant_id !== undefined) updatePayload.tenant_id = validated.tenant_id;
  if (validated.lease_id !== undefined) updatePayload.lease_id = validated.lease_id;
  if (validated.invoice_id !== undefined) updatePayload.invoice_id = validated.invoice_id;
  if (validated.gst_inclusive !== undefined) updatePayload.gst_inclusive = validated.gst_inclusive;
  if (validated.gst_amount !== undefined) updatePayload.gst_amount = validated.gst_amount;
  if (validated.tax_classification_id !== undefined) updatePayload.tax_classification_id = validated.tax_classification_id;
  if (validated.receipt_url !== undefined) updatePayload.receipt_url = validated.receipt_url;
  if (validated.receipt_blob_path !== undefined) updatePayload.receipt_blob_path = validated.receipt_blob_path;
  if (validated.receipt_file_name !== undefined) updatePayload.receipt_file_name = validated.receipt_file_name;
  if (validated.receipt_file_size !== undefined) updatePayload.receipt_file_size = validated.receipt_file_size;
  if (validated.receipt_mime_type !== undefined) updatePayload.receipt_mime_type = validated.receipt_mime_type;
  if (validated.receipt_uploaded_at !== undefined) updatePayload.receipt_uploaded_at = validated.receipt_uploaded_at;
  if (validated.image_name !== undefined && (validated.image_name !== null || current.image_name !== undefined)) {
    updatePayload.image_name = validated.image_name;
  }
  if (validated.image_url !== undefined && (validated.image_url !== null || current.image_url !== undefined)) {
    updatePayload.image_url = validated.image_url;
  }

  const { error } = await supabase
    .from('transactions')
    .update(updatePayload as never)
    .eq('id', id);

  if (error) {
    console.error('Error updating transaction:', error);
    throw new Error(`Failed to update transaction: ${error.message}`);
  }

  // Log activity
  try {
    const adminClient = await createAdminClient();
    await adminClient.from('activity_logs').insert({
      workspace_id: current.workspace_id,
      property_id: current.property_id,
      actor_id: userId || null,
      action: 'transaction_updated',
      entity_type: 'transaction',
      entity_id: id,
      metadata: { changes: updatePayload },
    } as never);
  } catch (logErr) {
    console.warn('Could not write to activity log:', logErr);
  }

  if (current.workspace_id) {
    serverCache.invalidateWorkspace(current.workspace_id);
  }
  const updatedTx = await getTransactionById(id);
  if (!updatedTx) throw new Error('Failed to retrieve updated transaction.');
  return updatedTx;
}

/**
 * Delete a transaction
 */
export async function deleteTransaction(id: string, userId?: string): Promise<boolean> {
  const current = await getTransactionById(id);
  if (!current) throw new Error('Transaction not found.');

  const supabase = await createClient();
  const { error } = await supabase.from('transactions').delete().eq('id', id);

  if (error) {
    console.error('Error deleting transaction:', error);
    throw new Error(`Failed to delete transaction: ${error.message}`);
  }

  // Log activity
  try {
    const adminClient = await createAdminClient();
    await adminClient.from('activity_logs').insert({
      workspace_id: current.workspace_id,
      property_id: current.property_id,
      actor_id: userId || null,
      action: 'transaction_deleted',
      entity_type: 'transaction',
      entity_id: id,
      metadata: {
        amount: current.amount,
        type: current.transaction_type,
        category: current.category?.name,
      },
    } as never);
  } catch (logErr) {
    console.warn('Could not write to activity log:', logErr);
  }

  if (current.workspace_id) {
    serverCache.invalidateWorkspace(current.workspace_id);
  }
  return true;
}

export interface FinancialPageData {
  transactions: TransactionDTO[];
  ledgerEntries: LedgerEntryDTO[];
  summary: FinancialSummaryDTO;
  categories: CategoryDTO[];
}

/**
 * Consolidated single-pass fetch for transactions page (eliminates 3x duplicate fetch)
 */
export async function getFinancialPageData(
  filters: TransactionFilterParams = {}
): Promise<FinancialPageData> {
  const [transactions, categories] = await Promise.all([
    getTransactions(filters),
    getCategories(),
  ]);

  const ledgerEntries = calculateLedger(transactions);
  const summary = calculateFinancialSummary(transactions);

  return {
    transactions,
    ledgerEntries,
    summary,
    categories,
  };
}

/**
 * Fetch dynamically generated Ledger entries with running balance
 */
export async function getLedger(filters: TransactionFilterParams = {}): Promise<LedgerEntryDTO[]> {
  const transactions = await getTransactions(filters);
  return calculateLedger(transactions);
}

/**
 * Fetch financial summary (KPIs, category breakdowns, monthly trends)
 */
export async function getFinancialOverview(
  filters: TransactionFilterParams = {}
): Promise<FinancialSummaryDTO> {
  const transactions = await getTransactions(filters);
  return calculateFinancialSummary(transactions);
}

/**
 * Generate CSV string from ledger entries
 */
export function generateLedgerCsv(entries: LedgerEntryDTO[]): string {
  const headers = [
    'DATE',
    'REF.',
    'A/C',
    'TYPE',
    'PROPERTY',
    'DETAILS',
    'PAYEE / PAYER',
    'DEBIT ($)',
    'CREDIT ($)',
    'BALANCE ($)',
    'IMAGE NAME',
    'IMAGE URL',
  ];

  const escapeCsv = (val: string | number | null | undefined): string => {
    if (val === null || val === undefined) return '';
    let str = String(val);
    if (/^[=+\-@\t\r]/.test(str)) {
      str = `'${str}`;
    }
    str = str.replace(/"/g, '""');
    return `"${str}"`;
  };

  const rows = entries.map((e) => {
    const tx = e.transaction;
    const payeePayer =
      tx?.vendor_name ||
      (tx?.tenant ? `${tx.tenant.first_name || ''} ${tx.tenant.last_name || ''}`.trim() : '') ||
      '';
    const isExp = isExpense(e.transaction_type);
    const isInc = isIncome(e.transaction_type);

    return [
      escapeCsv(e.date),
      escapeCsv(e.reference || tx?.invoice?.invoice_number || ''),
      escapeCsv(e.category_name),
      escapeCsv(isInc ? 'INCOME' : 'EXPENSE'),
      escapeCsv(e.property_name),
      escapeCsv(e.description),
      escapeCsv(payeePayer),
      escapeCsv(isExp && e.money_out > 0 ? e.money_out.toFixed(2) : ''),
      escapeCsv(isInc && e.money_in > 0 ? e.money_in.toFixed(2) : ''),
      escapeCsv(e.running_balance.toFixed(2)),
      escapeCsv(tx?.image_name || ''),
      escapeCsv(tx?.image_url || ''),
    ];
  });

  return [headers.join(','), ...rows.map((r) => r.join(','))].join('\r\n');
}

/**
 * Creates a batch of auto-allocated transactions across multiple active leases.
 */
export async function createBatchAutoAllocatedTransactions(
  input: {
    totalAmount: number;
    transaction_category_id: string;
    transaction_date: string;
    payment_method?: string;
    workspace_id: string;
    description?: string;
    notes?: string;
    allocations: Array<{
      lease_id: string;
      property_id: string;
      tenant_id?: string | null;
      allocated_amount: number;
      property_name?: string;
    }>;
  },
  userId: string
): Promise<TransactionDTO[]> {
  const supabase = await createClient();

  const validAllocations = input.allocations.filter((a) => a.allocated_amount > 0);

  if (validAllocations.length === 0) {
    throw new Error('No non-zero allocations provided for batch processing.');
  }

  for (const allocation of validAllocations) {
    const { data: leaseData, error: leaseError } = await supabase
      .from('leases')
      .select('id, property_id, property:properties!inner(workspace_id)')
      .eq('id', allocation.lease_id)
      .maybeSingle();

    const lease = leaseData as unknown as {
      id: string;
      property_id: string;
      property: { workspace_id: string };
    } | null;

    if (leaseError || !lease) throw new Error('An allocated lease was not found.');
    if (lease.property_id !== allocation.property_id) {
      throw new Error('An allocated lease does not belong to its selected property.');
    }
    assertPropertyWorkspaceMatch(input.workspace_id, lease.property.workspace_id);
  }

  const batchRef = `ALLOC-${Date.now().toString().slice(-6)}`;
  const baseDescription = input.description || 'Auto-Allocated Rent Payment';

  const rowsToInsert = validAllocations.map((item) => ({
    amount: item.allocated_amount,
    transaction_type: 'income',
    transaction_category_id: input.transaction_category_id,
    transaction_date: input.transaction_date,
    property_id: item.property_id,
    lease_id: item.lease_id,
    tenant_id: item.tenant_id || null,
    workspace_id: input.workspace_id,
    payment_method: input.payment_method || 'bank_transfer',
    description: `${baseDescription} (${item.property_name || 'Lease'})`,
    reference: batchRef,
    notes: input.notes
      ? `${input.notes} [Auto-allocated batch ${batchRef}]`
      : `Auto-allocated from total lump-sum payment of $${input.totalAmount.toFixed(2)} [Ref: ${batchRef}]`,
    status: 'completed',
    created_by: userId,
  }));

  const { data, error } = await supabase.from('transactions').insert(rowsToInsert as never).select(`
    id,
    amount,
    transaction_type,
    transaction_category_id,
    transaction_date,
    payment_method,
    description,
    reference,
    vendor_name,
    notes,
    status,
    tenant_id,
    lease_id,
    invoice_id,
    property_id,
    workspace_id,
    created_by,
    created_at,
    updated_at,
    category:categories(id, transaction_type, name, description, is_active, created_at, updated_at),
    property:properties(id, name, address_line_1, city, state),
    tenant:tenants(id, first_name, last_name, email),
    lease:leases(id, start_date, end_date, rent_amount, status)
  `);

  if (error) {
    console.error('Error creating batch transactions:', error);
    throw new Error(`Failed to create auto-allocated transactions: ${error.message}`);
  }

  return (data || []) as TransactionDTO[];
}

export interface BulkImportTransactionRowInput {
  rowNumber: number;
  transaction_date: string;
  transaction_type: TransactionType;
  property_id: string;
  transaction_category_id: string;
  amount: number;
  description?: string | null;
  payment_method?: string | null;
  status?: string | null;
  reference?: string | null;
  vendor_name?: string | null;
  notes?: string | null;
  image_name?: string | null;
  image_url?: string | null;
}

export interface BulkTransactionImportResult {
  success: boolean;
  importedCount: number;
  skippedCount: number;
  errors: Array<{ rowNumber: number; message: string }>;
  error?: string;
}

/**
 * Bulk import validated transactions with server-side validation,
 * property-level RBAC permission checks, and RLS-enforced batch insertion.
 */
export async function bulkImportTransactions(
  rows: BulkImportTransactionRowInput[],
  workspaceId: string,
  userId: string
): Promise<BulkTransactionImportResult> {
  if (!Array.isArray(rows) || rows.length === 0) {
    return {
      success: false,
      importedCount: 0,
      skippedCount: 0,
      errors: [],
      error: 'No valid transactions were provided for import.',
    };
  }

  if (rows.length > 1000) {
    return {
      success: false,
      importedCount: 0,
      skippedCount: rows.length,
      errors: [],
      error: 'Import exceeds the maximum limit of 1,000 transactions per batch.',
    };
  }

  const supabase = await createClient();

  // 1. Collect unique property IDs and verify workspace ownership + financial.manage permission
  const uniquePropertyIds = Array.from(new Set(rows.map((r) => r.property_id).filter(Boolean)));
  const { data: workspaceProps, error: propsErr } = await supabase
    .from('properties')
    .select('id, workspace_id')
    .in('id', uniquePropertyIds)
    .eq('workspace_id', workspaceId);

  if (propsErr) {
    throw new Error(`Failed to verify properties: ${propsErr.message}`);
  }

  const accessiblePropIds = new Set(((workspaceProps || []) as Array<{ id: string }>).map((p) => p.id));
  const permittedPropIds = new Set<string>();

  for (const propId of uniquePropertyIds) {
    if (!accessiblePropIds.has(propId)) continue;
    const { data: hasPerm, error: permErr } = await supabase.rpc(
      'has_property_permission' as never,
      { p_property_id: propId, p_permission: 'financial.manage' } as never
    );
    if (!permErr && hasPerm) {
      permittedPropIds.add(propId);
    }
  }

  // 2. Load active categories for server-side type consistency validation
  const categories = await getCategories();
  const categoryMap = new Map<string, CategoryDTO>();
  for (const c of categories) {
    categoryMap.set(c.id, c);
  }

  // 3. Validate each row server-side
  const validPayloads: Array<{ rowNumber: number; payload: Record<string, unknown> }> = [];
  const rowErrors: Array<{ rowNumber: number; message: string }> = [];

  for (const row of rows) {
    if (!permittedPropIds.has(row.property_id)) {
      rowErrors.push({
        rowNumber: row.rowNumber,
        message: 'You do not have permission to create transactions for this property.',
      });
      continue;
    }

    const cat = categoryMap.get(row.transaction_category_id);
    if (!cat || !cat.is_active) {
      rowErrors.push({ rowNumber: row.rowNumber, message: 'Category not found or inactive.' });
      continue;
    }
    if (cat.transaction_type !== row.transaction_type) {
      rowErrors.push({
        rowNumber: row.rowNumber,
        message: `Category "${cat.name}" does not match transaction type "${row.transaction_type}".`,
      });
      continue;
    }

    const parsed = createTransactionSchema.safeParse({
      amount: Number(row.amount),
      transaction_type: row.transaction_type,
      transaction_category_id: row.transaction_category_id,
      transaction_date: row.transaction_date,
      property_id: row.property_id,
      workspace_id: workspaceId,
      payment_method: row.payment_method || 'bank_transfer',
      status: row.status || 'completed',
      description: row.description || null,
      reference: row.reference || null,
      vendor_name: row.vendor_name || null,
      notes: row.notes || null,
      image_name: row.image_name || null,
      image_url: row.image_url || null,
    });

    if (!parsed.success) {
      const msg = parsed.error.errors.map((e) => e.message).join('; ');
      rowErrors.push({ rowNumber: row.rowNumber, message: msg });
      continue;
    }

    const v = parsed.data;
    const payload: Record<string, unknown> = {
      amount: v.amount,
      transaction_type: v.transaction_type,
      transaction_category_id: v.transaction_category_id,
      transaction_date: v.transaction_date,
      property_id: v.property_id,
      workspace_id: workspaceId,
      payment_method: v.payment_method || null,
      description: v.description || null,
      reference: v.reference || null,
      vendor_name: v.vendor_name || null,
      notes: v.notes || null,
      status: v.status || 'completed',
      created_by: userId,
    };

    if (v.image_name) payload.image_name = v.image_name;
    if (v.image_url) payload.image_url = v.image_url;

    validPayloads.push({ rowNumber: row.rowNumber, payload });
  }

  if (validPayloads.length === 0) {
    return {
      success: false,
      importedCount: 0,
      skippedCount: rowErrors.length,
      errors: rowErrors,
      error: rowErrors[0]?.message || 'No valid transactions could be imported.',
    };
  }

  // 4. Batch insert in chunks of 100 using user's authenticated client (RLS enforced)
  const CHUNK_SIZE = 100;
  let importedCount = 0;

  for (let i = 0; i < validPayloads.length; i += CHUNK_SIZE) {
    const chunk = validPayloads.slice(i, i + CHUNK_SIZE);
    const { data: inserted, error: insertErr } = await supabase
      .from('transactions')
      .insert(chunk.map((c) => c.payload) as never)
      .select('id');

    if (insertErr) {
      const isMissingCol =
        insertErr.code === '42703' ||
        insertErr.code === 'PGRST204' ||
        insertErr.message?.includes('image_name') ||
        insertErr.message?.includes('image_url');

      if (isMissingCol) {
        return {
          success: false,
          importedCount,
          skippedCount: rows.length - importedCount,
          errors: rowErrors,
          error:
            'Database migration required: please run 20261204000000_transaction_image_fields.sql in Supabase to store Image Name and Image URL.',
        };
      }

      return {
        success: false,
        importedCount,
        skippedCount: rows.length - importedCount,
        errors: rowErrors,
        error: `Database error during import: ${insertErr.message}`,
      };
    }

    importedCount += (inserted || []).length;
  }

  // 5. Audit log
  try {
    const adminClient = await createAdminClient();
    await adminClient.from('activity_logs').insert({
      workspace_id: workspaceId,
      property_id: uniquePropertyIds.length === 1 ? uniquePropertyIds[0] : null,
      actor_id: userId,
      action: 'transactions_bulk_imported',
      entity_type: 'transaction',
      metadata: {
        importedCount,
        skippedCount: rowErrors.length,
      },
    } as never);
  } catch (logErr) {
    console.warn('Could not write bulk import activity log:', logErr);
  }

  serverCache.invalidateWorkspace(workspaceId);

  return {
    success: true,
    importedCount,
    skippedCount: rowErrors.length,
    errors: rowErrors,
  };
}

