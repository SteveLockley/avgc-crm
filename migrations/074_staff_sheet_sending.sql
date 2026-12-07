-- Where each month's wages information sheet went when the month was closed:
-- the copy saved in SharePoint (read back through the CRM, Payroll group only), who it was emailed to and when, and what went
-- wrong if either did not happen. Run once (ALTER TABLE cannot be repeated).
-- Also run on the practice database (alnmouth-golf-practice).

ALTER TABLE staff_pay_periods ADD COLUMN sheet_file TEXT;      -- its path in the SharePoint IT site; opened through the CRM
ALTER TABLE staff_pay_periods ADD COLUMN emailed_to TEXT;
ALTER TABLE staff_pay_periods ADD COLUMN emailed_at TEXT;
ALTER TABLE staff_pay_periods ADD COLUMN send_error TEXT;
