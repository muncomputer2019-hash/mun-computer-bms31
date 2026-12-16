-- ============================================================================
-- MUN COMPUTER — Migration 011: Counter Consolidation & Daily Cash Counting
-- Idempotent one-time SQL migration (ZERO record deletion):
--   1. Consolidates active counters to COUNTER-1 (Kiosk Banking / PNB CSP)
--      and COUNTER-2 (Shop Cash Drawer / GL 1001).
--   2. Remaps historical counter codes:
--        CTR-01, CTR-02, PETTY-01 -> COUNTER-2
--        PNB-CSP-01               -> COUNTER-1
--   3. Transfers any remaining balance in GL 1002 & GL 1003 to GL 1001 via
--      a single balanced Journal Voucher before marking GL 1002/1003 archived.
--   4. Extends daily_cash_closings to support separate OPENING / CLOSING rows
--      per (counter_id, closing_date, entry_type) without deleting history.
-- ============================================================================

USE `mun_computer_db`;

SET NAMES utf8mb4;
SET time_zone = '+05:30';

DROP PROCEDURE IF EXISTS `sp_mun_migrate_011_counter_consolidation`;

DELIMITER $$

CREATE PROCEDURE `sp_mun_migrate_011_counter_consolidation`()
BEGIN
  DECLARE v_already_done INT DEFAULT 0;
  DECLARE v_bal_1002 DECIMAL(16,2) DEFAULT 0.00;
  DECLARE v_bal_1003 DECIMAL(16,2) DEFAULT 0.00;
  DECLARE v_net_transfer DECIMAL(16,2) DEFAULT 0.00;
  DECLARE v_jv_no VARCHAR(40) DEFAULT 'MC-JV-MIG-011-0001';
  DECLARE v_fy_code VARCHAR(16) DEFAULT 'FY 2026-27';
  DECLARE v_period_code VARCHAR(16);
  DECLARE v_has_entry_type INT DEFAULT 0;
  DECLARE v_has_old_uk INT DEFAULT 0;
  DECLARE v_counter_1_id BIGINT UNSIGNED DEFAULT NULL;
  DECLARE v_counter_2_id BIGINT UNSIGNED DEFAULT NULL;

  SELECT COUNT(*) INTO v_already_done
    FROM `fin_journal_vouchers`
   WHERE `idempotency_key` = 'migration:011:counter-consolidation:gl-transfer';

  -- 1. Ensure canonical COUNTER-1 and COUNTER-2 rows exist in `counters`
  INSERT INTO `counters` (`branch_id`, `counter_code`, `name`, `status`)
  VALUES
    (1, 'COUNTER-1', 'Counter 1 – Kiosk Banking / PNB CSP', 'active'),
    (1, 'COUNTER-2', 'Counter 2 – Shop Cash Drawer', 'active')
  ON DUPLICATE KEY UPDATE
    `name` = VALUES(`name`),
    `status` = 'active';

  SELECT `id` INTO v_counter_1_id FROM `counters` WHERE `counter_code` = 'COUNTER-1' LIMIT 1;
  SELECT `id` INTO v_counter_2_id FROM `counters` WHERE `counter_code` = 'COUNTER-2' LIMIT 1;

  -- 2. Re-point daily_cash_closings foreign key rows non-destructively & archive legacy counters
  IF v_counter_2_id IS NOT NULL THEN
    UPDATE `daily_cash_closings` dcc
    JOIN `counters` c ON c.id = dcc.counter_id
       SET dcc.counter_id = v_counter_2_id
     WHERE c.counter_code IN ('CTR-01', 'CTR-02', 'PETTY-01');
  END IF;

  IF v_counter_1_id IS NOT NULL THEN
    UPDATE `daily_cash_closings` dcc
    JOIN `counters` c ON c.id = dcc.counter_id
       SET dcc.counter_id = v_counter_1_id
     WHERE c.counter_code = 'PNB-CSP-01';
  END IF;

  UPDATE `counters`
     SET `status` = 'inactive'
   WHERE `counter_code` IN ('CTR-01', 'CTR-02', 'PETTY-01', 'PNB-CSP-01');

  -- 3. Historical ERP counter mapping (no deletion)
  UPDATE `erp_applications`
     SET `assigned_counter_code` = CASE
       WHEN `assigned_counter_code` = 'PNB-CSP-01' THEN 'COUNTER-1'
       WHEN `assigned_counter_code` IN ('CTR-01', 'CTR-02', 'PETTY-01') THEN 'COUNTER-2'
       ELSE `assigned_counter_code`
     END
   WHERE `assigned_counter_code` IN ('CTR-01', 'CTR-02', 'PETTY-01', 'PNB-CSP-01');

  UPDATE `application_assignment_history`
     SET `previous_counter_code` = CASE
           WHEN `previous_counter_code` = 'PNB-CSP-01' THEN 'COUNTER-1'
           WHEN `previous_counter_code` IN ('CTR-01', 'CTR-02', 'PETTY-01') THEN 'COUNTER-2'
           ELSE `previous_counter_code`
         END,
         `new_counter_code` = CASE
           WHEN `new_counter_code` = 'PNB-CSP-01' THEN 'COUNTER-1'
           WHEN `new_counter_code` IN ('CTR-01', 'CTR-02', 'PETTY-01') THEN 'COUNTER-2'
           ELSE `new_counter_code`
         END
   WHERE `previous_counter_code` IN ('CTR-01', 'CTR-02', 'PETTY-01', 'PNB-CSP-01')
      OR `new_counter_code` IN ('CTR-01', 'CTR-02', 'PETTY-01', 'PNB-CSP-01');

  UPDATE `reassignment_requests`
     SET `proposed_counter_code` = CASE
       WHEN `proposed_counter_code` = 'PNB-CSP-01' THEN 'COUNTER-1'
       WHEN `proposed_counter_code` IN ('CTR-01', 'CTR-02', 'PETTY-01') THEN 'COUNTER-2'
       ELSE `proposed_counter_code`
     END
   WHERE `proposed_counter_code` IN ('CTR-01', 'CTR-02', 'PETTY-01', 'PNB-CSP-01');

  -- 4. Historical Finance PNB CSP Ledger & Cash Counters consolidation
  UPDATE `fin_pnb_csp_ledger`
     SET `csp_counter_code` = 'COUNTER-1'
   WHERE `csp_counter_code` = 'PNB-CSP-01';

  INSERT INTO `fin_cash_counters` (`counter_code`, `counter_name`, `entity_code`, `custodian_user_id`, `opening_balance`, `current_balance`, `is_csp_counter`, `status`)
  VALUES
    ('COUNTER-1', 'COUNTER-1 · Kiosk Banking / PNB CSP (Isolated)', 'ENT-PNB-CSP', 'MC2627110001', 0.00, 0.00, 1, 'Open'),
    ('COUNTER-2', 'COUNTER-2 · Shop Cash Drawer (GL 1001)', 'ENT-MAIN', 'MC2627110002', 0.00, 0.00, 0, 'Open')
  ON DUPLICATE KEY UPDATE
    `counter_name` = VALUES(`counter_name`),
    `entity_code` = VALUES(`entity_code`),
    `is_csp_counter` = VALUES(`is_csp_counter`),
    `status` = 'Open';

  UPDATE `fin_cash_counters`
     SET `status` = 'Closed'
   WHERE `counter_code` IN ('CTR-01', 'CTR-02', 'PETTY-01', 'PNB-CSP-01');

  -- 5. Compute GL 1002 & GL 1003 balances; post idempotent balanced JV to GL 1001 if non-zero
  IF v_already_done = 0 THEN
    SELECT COALESCE(SUM(jl.debit_amount - jl.credit_amount), 0.00) INTO v_bal_1002
      FROM `fin_journal_lines` jl
      JOIN `fin_journal_vouchers` jv ON jv.voucher_no = jl.voucher_no
     WHERE jv.status = 'Posted' AND jv.entity_code = 'ENT-MAIN' AND jl.account_code = '1002';

    SELECT COALESCE(SUM(jl.debit_amount - jl.credit_amount), 0.00) INTO v_bal_1003
      FROM `fin_journal_lines` jl
      JOIN `fin_journal_vouchers` jv ON jv.voucher_no = jl.voucher_no
     WHERE jv.status = 'Posted' AND jv.entity_code = 'ENT-MAIN' AND jl.account_code = '1003';

    SET v_net_transfer = ROUND(v_bal_1002 + v_bal_1003, 2);
    SET v_period_code = DATE_FORMAT(CURDATE(), '%Y-%m');

    IF ABS(v_bal_1002) >= 0.01 OR ABS(v_bal_1003) >= 0.01 THEN
      INSERT IGNORE INTO `fin_journal_vouchers` (
        `voucher_no`, `idempotency_key`, `entity_code`, `branch_code`, `cost_center`,
        `fy_code`, `period_code`, `voucher_date`, `voucher_type`, `reference_type`, `reference_id`,
        `narration`, `total_debit`, `total_credit`, `status`, `created_by`, `approved_by`, `posted_at`
      ) VALUES (
        v_jv_no,
        'migration:011:counter-consolidation:gl-transfer',
        'ENT-MAIN',
        'BR-01',
        'TREASURY',
        v_fy_code,
        v_period_code,
        CURDATE(),
        'Journal',
        'COUNTER_CONSOLIDATION_MIGRATION',
        'COUNTER-2',
        'One-time idempotent consolidation of GL 1002 & GL 1003 balances into COUNTER-2 (GL 1001)',
        ABS(v_net_transfer) + IF(v_bal_1002 < 0, ABS(v_bal_1002), 0) + IF(v_bal_1003 < 0, ABS(v_bal_1003), 0),
        ABS(v_net_transfer) + IF(v_bal_1002 < 0, ABS(v_bal_1002), 0) + IF(v_bal_1003 < 0, ABS(v_bal_1003), 0),
        'Posted',
        'SYSTEM_MIGRATION',
        'SYSTEM_MIGRATION',
        NOW()
      );

      IF ABS(v_net_transfer) >= 0.01 THEN
        INSERT INTO `fin_journal_lines` (`voucher_no`, `line_no`, `account_code`, `party_type`, `cost_center`, `debit_amount`, `credit_amount`, `description`)
        VALUES (
          v_jv_no, 1, '1001', 'NONE', 'TREASURY',
          IF(v_net_transfer > 0, v_net_transfer, 0.00),
          IF(v_net_transfer < 0, ABS(v_net_transfer), 0.00),
          'Consolidated Shop Cash Drawer (COUNTER-2) transfer-in'
        );
      END IF;

      IF ABS(v_bal_1002) >= 0.01 THEN
        INSERT INTO `fin_journal_lines` (`voucher_no`, `line_no`, `account_code`, `party_type`, `cost_center`, `debit_amount`, `credit_amount`, `description`)
        VALUES (
          v_jv_no, 2, '1002', 'NONE', 'TREASURY',
          IF(v_bal_1002 < 0, ABS(v_bal_1002), 0.00),
          IF(v_bal_1002 > 0, v_bal_1002, 0.00),
          'Consolidate GL 1002 balance into GL 1001'
        );
      END IF;

      IF ABS(v_bal_1003) >= 0.01 THEN
        INSERT INTO `fin_journal_lines` (`voucher_no`, `line_no`, `account_code`, `party_type`, `cost_center`, `debit_amount`, `credit_amount`, `description`)
        VALUES (
          v_jv_no, 3, '1003', 'NONE', 'TREASURY',
          IF(v_bal_1003 < 0, ABS(v_bal_1003), 0.00),
          IF(v_bal_1003 > 0, v_bal_1003, 0.00),
          'Consolidate GL 1003 balance into GL 1001'
        );
      END IF;
    END IF;
  END IF;

  -- Mark GL 1002 and GL 1003 archived/inactive and update GL 1001 label
  UPDATE `fin_chart_of_accounts`
     SET `account_name` = 'Cash Drawer — COUNTER-2 (Shop)',
         `status` = 'active'
   WHERE `account_code` = '1001';

  UPDATE `fin_chart_of_accounts`
     SET `status` = 'archived'
   WHERE `account_code` IN ('1002', '1003');

  -- 6. Extend daily_cash_closings for separate OPENING & CLOSING entries per (counter_id, closing_date)
  SELECT COUNT(*) INTO v_has_entry_type
    FROM `information_schema`.`columns`
   WHERE `table_schema` = DATABASE()
     AND `table_name` = 'daily_cash_closings'
     AND `column_name` = 'entry_type';

  IF v_has_entry_type = 0 THEN
    ALTER TABLE `daily_cash_closings`
      ADD COLUMN `entry_type` ENUM('OPENING', 'CLOSING') NOT NULL DEFAULT 'CLOSING' AFTER `closing_date`,
      ADD COLUMN `denomination_json` JSON NULL AFTER `actual_cash_count`,
      ADD COLUMN `is_locked` TINYINT(1) NOT NULL DEFAULT 1 AFTER `approval_status`;
  END IF;

  SELECT COUNT(*) INTO v_has_old_uk
    FROM `information_schema`.`statistics`
   WHERE `table_schema` = DATABASE()
     AND `table_name` = 'daily_cash_closings'
     AND `index_name` = 'uk_counter_date';

  IF v_has_old_uk > 0 THEN
    ALTER TABLE `daily_cash_closings`
      DROP INDEX `uk_counter_date`,
      ADD UNIQUE KEY `uk_counter_date_type` (`counter_id`, `closing_date`, `entry_type`);
  END IF;
END$$

DELIMITER ;

CALL `sp_mun_migrate_011_counter_consolidation`();
DROP PROCEDURE IF EXISTS `sp_mun_migrate_011_counter_consolidation`;
