-- ====================================================================
-- PropertyLedge Bulk Transaction Upload: Image Reference Fields
-- Migration: 20261204000000_transaction_image_fields.sql
-- ====================================================================

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'transactions' AND column_name = 'image_name'
  ) THEN
    ALTER TABLE public.transactions ADD COLUMN image_name TEXT;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'transactions' AND column_name = 'image_url'
  ) THEN
    ALTER TABLE public.transactions ADD COLUMN image_url TEXT;
  END IF;
END $$;
