-- Every tenant-owned table carries company_id. Composite foreign keys such as
-- (company_id, user_id) make the database itself reject cross-tenant links.

CREATE TABLE plans (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(40) NOT NULL UNIQUE,
  name VARCHAR(100) NOT NULL,
  description VARCHAR(500) NOT NULL DEFAULT '',
  price_monthly DECIMAL(10,2) NOT NULL,
  price_yearly DECIMAL(10,2) NOT NULL,
  currency CHAR(3) NOT NULL DEFAULT 'USD',
  max_employees INT UNSIGNED NOT NULL,
  features JSON NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE companies (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(150) NOT NULL,
  email VARCHAR(190) NOT NULL,
  phone VARCHAR(40) NULL,
  address VARCHAR(300) NULL,
  status ENUM('ACTIVE','SUSPENDED') NOT NULL DEFAULT 'ACTIVE',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE company_settings (
  company_id INT UNSIGNED PRIMARY KEY,
  timezone VARCHAR(64) NOT NULL DEFAULT 'UTC',
  work_days JSON NOT NULL COMMENT 'ISO weekdays, 1 = Monday',
  office_latitude DECIMAL(10,7) NULL,
  office_longitude DECIMAL(10,7) NULL,
  geofence_radius_m INT UNSIGNED NOT NULL DEFAULT 200,
  geofence_enforced BOOLEAN NOT NULL DEFAULT FALSE,
  photo_required BOOLEAN NOT NULL DEFAULT TRUE,
  late_grace_minutes INT UNSIGNED NOT NULL DEFAULT 10,
  reminder_minutes_before INT UNSIGNED NOT NULL DEFAULT 15,
  max_offline_hours INT UNSIGNED NOT NULL DEFAULT 48,
  FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE
);

CREATE TABLE subscriptions (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL,
  plan_id INT UNSIGNED NOT NULL,
  status ENUM('PENDING','TRIALING','ACTIVE','REJECTED','CANCELLED') NOT NULL,
  billing_cycle ENUM('MONTHLY','YEARLY') NOT NULL DEFAULT 'MONTHLY',
  price DECIMAL(10,2) NOT NULL,
  currency CHAR(3) NOT NULL,
  starts_at DATETIME NULL,
  ends_at DATETIME NULL,
  payment_reference VARCHAR(190) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE,
  FOREIGN KEY (plan_id) REFERENCES plans(id),
  KEY (company_id, status, ends_at),
  KEY (status)
);

CREATE TABLE shifts (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL,
  name VARCHAR(100) NOT NULL,
  start_time TIME NOT NULL,
  end_time TIME NOT NULL COMMENT 'end <= start means the shift ends the next day',
  break_minutes INT UNSIGNED NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  UNIQUE KEY (company_id, id),
  UNIQUE KEY (company_id, name),
  FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE
);

CREATE TABLE users (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NULL COMMENT 'NULL only for SUPER_ADMIN',
  role ENUM('SUPER_ADMIN','COMPANY_ADMIN','EMPLOYEE') NOT NULL,
  name VARCHAR(150) NOT NULL,
  email VARCHAR(190) NOT NULL UNIQUE,
  password_hash VARCHAR(100) NOT NULL,
  employee_code VARCHAR(40) NULL,
  phone VARCHAR(40) NULL,
  department VARCHAR(100) NULL,
  position VARCHAR(100) NULL,
  default_shift_id INT UNSIGNED NULL,
  status ENUM('ACTIVE','INACTIVE') NOT NULL DEFAULT 'ACTIVE',
  token_version INT UNSIGNED NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY (company_id, id),
  UNIQUE KEY (company_id, employee_code),
  FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, default_shift_id) REFERENCES shifts(company_id, id),
  CONSTRAINT tenant_role CHECK ((role = 'SUPER_ADMIN') = (company_id IS NULL))
);

CREATE TABLE refresh_tokens (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id INT UNSIGNED NOT NULL,
  family CHAR(36) NOT NULL,
  token_hash CHAR(64) NOT NULL UNIQUE,
  expires_at DATETIME NOT NULL,
  rotated_at DATETIME NULL,
  revoked_at DATETIME NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  KEY (family),
  KEY (expires_at)
);

CREATE TABLE devices (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id INT UNSIGNED NOT NULL,
  installation_id VARCHAR(190) NOT NULL UNIQUE COMMENT 'Firebase Installation ID',
  platform ENUM('ANDROID','IOS') NOT NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE files (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL,
  owner_id INT UNSIGNED NOT NULL,
  path VARCHAR(255) NOT NULL,
  original_name VARCHAR(255) NOT NULL,
  mime VARCHAR(120) NOT NULL,
  size INT UNSIGNED NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY (company_id, id),
  FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE,
  FOREIGN KEY (owner_id) REFERENCES users(id)
);

CREATE TABLE schedules (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL,
  user_id INT UNSIGNED NOT NULL,
  work_date DATE NOT NULL,
  shift_id INT UNSIGNED NULL COMMENT 'NULL = day off',
  UNIQUE KEY (user_id, work_date),
  KEY (company_id, work_date),
  FOREIGN KEY (company_id, user_id) REFERENCES users(company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, shift_id) REFERENCES shifts(company_id, id)
);

CREATE TABLE attendances (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL,
  user_id INT UNSIGNED NOT NULL,
  shift_id INT UNSIGNED NULL,
  work_date DATE NOT NULL,
  status ENUM('ON_TIME','LATE') NOT NULL,
  late_minutes INT UNSIGNED NOT NULL DEFAULT 0,
  early_leave_minutes INT UNSIGNED NOT NULL DEFAULT 0,
  work_minutes INT UNSIGNED NULL,
  check_in_at DATETIME(3) NOT NULL,
  check_in_latitude DECIMAL(10,7) NULL,
  check_in_longitude DECIMAL(10,7) NULL,
  check_in_distance_m INT UNSIGNED NULL,
  check_in_file_id INT UNSIGNED NULL,
  check_in_offline BOOLEAN NOT NULL DEFAULT FALSE,
  check_in_client_id CHAR(36) NULL,
  check_out_at DATETIME(3) NULL,
  check_out_latitude DECIMAL(10,7) NULL,
  check_out_longitude DECIMAL(10,7) NULL,
  check_out_distance_m INT UNSIGNED NULL,
  check_out_file_id INT UNSIGNED NULL,
  check_out_offline BOOLEAN NOT NULL DEFAULT FALSE,
  check_out_client_id CHAR(36) NULL,
  note VARCHAR(500) NULL,
  corrected_by INT UNSIGNED NULL,
  UNIQUE KEY (user_id, work_date),
  UNIQUE KEY (user_id, check_in_client_id),
  UNIQUE KEY (user_id, check_out_client_id),
  KEY (company_id, work_date),
  FOREIGN KEY (company_id, user_id) REFERENCES users(company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, shift_id) REFERENCES shifts(company_id, id),
  FOREIGN KEY (company_id, check_in_file_id) REFERENCES files(company_id, id),
  FOREIGN KEY (company_id, check_out_file_id) REFERENCES files(company_id, id),
  FOREIGN KEY (corrected_by) REFERENCES users(id)
);

CREATE TABLE leave_types (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL,
  name VARCHAR(100) NOT NULL,
  days_per_year INT UNSIGNED NULL COMMENT 'NULL = unlimited',
  is_paid BOOLEAN NOT NULL DEFAULT TRUE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  UNIQUE KEY (company_id, id),
  UNIQUE KEY (company_id, name),
  FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE
);

CREATE TABLE leave_requests (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL,
  user_id INT UNSIGNED NOT NULL,
  kind ENUM('LEAVE','PERMISSION') NOT NULL COMMENT 'PERMISSION = a few hours on one day',
  leave_type_id INT UNSIGNED NULL,
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  start_time TIME NULL,
  end_time TIME NULL,
  days INT UNSIGNED NOT NULL DEFAULT 0,
  reason VARCHAR(1000) NOT NULL,
  file_id INT UNSIGNED NULL,
  status ENUM('PENDING','APPROVED','REJECTED','CANCELLED') NOT NULL DEFAULT 'PENDING',
  reviewed_by INT UNSIGNED NULL,
  reviewed_at DATETIME NULL,
  review_note VARCHAR(500) NULL,
  client_id CHAR(36) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY (user_id, client_id),
  KEY (company_id, status, start_date),
  KEY (user_id, start_date),
  FOREIGN KEY (company_id, user_id) REFERENCES users(company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, leave_type_id) REFERENCES leave_types(company_id, id),
  FOREIGN KEY (company_id, file_id) REFERENCES files(company_id, id),
  FOREIGN KEY (reviewed_by) REFERENCES users(id)
);

CREATE TABLE overtime_requests (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL,
  user_id INT UNSIGNED NOT NULL,
  work_date DATE NOT NULL,
  start_time TIME NOT NULL,
  end_time TIME NOT NULL,
  minutes INT UNSIGNED NOT NULL,
  reason VARCHAR(1000) NOT NULL,
  status ENUM('PENDING','APPROVED','REJECTED','CANCELLED') NOT NULL DEFAULT 'PENDING',
  reviewed_by INT UNSIGNED NULL,
  reviewed_at DATETIME NULL,
  review_note VARCHAR(500) NULL,
  client_id CHAR(36) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY (user_id, client_id),
  KEY (company_id, status, work_date),
  FOREIGN KEY (company_id, user_id) REFERENCES users(company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (reviewed_by) REFERENCES users(id)
);

CREATE TABLE documents (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL,
  user_id INT UNSIGNED NULL COMMENT 'NULL = visible to the whole company',
  title VARCHAR(200) NOT NULL,
  category VARCHAR(80) NOT NULL DEFAULT 'General',
  description VARCHAR(1000) NULL,
  file_id INT UNSIGNED NOT NULL,
  uploaded_by INT UNSIGNED NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY (company_id, created_at),
  FOREIGN KEY (company_id, user_id) REFERENCES users(company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, file_id) REFERENCES files(company_id, id),
  FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE,
  FOREIGN KEY (uploaded_by) REFERENCES users(id)
);

CREATE TABLE notifications (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id INT UNSIGNED NOT NULL,
  type VARCHAR(50) NOT NULL,
  title VARCHAR(200) NOT NULL,
  body VARCHAR(500) NOT NULL,
  dedupe_key VARCHAR(100) NULL COMMENT 'prevents sending the same reminder twice',
  read_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY (user_id, dedupe_key),
  KEY (user_id, read_at),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

INSERT INTO plans (code, name, description, price_monthly, price_yearly, max_employees, features) VALUES
  ('STARTER', 'Starter', 'Attendance, shifts and leave for small teams', 19, 190, 25, JSON_ARRAY()),
  ('BUSINESS', 'Business', 'Adds overtime and documents', 59, 590, 150, JSON_ARRAY('overtime', 'documents')),
  ('ENTERPRISE', 'Enterprise', 'Everything, for large organisations', 199, 1990, 5000, JSON_ARRAY('overtime', 'documents'));
