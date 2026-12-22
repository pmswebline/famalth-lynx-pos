'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Readable, Writable } = require('node:stream');
const { finished } = require('node:stream/promises');
const archiver = require('archiver');
const { createWriteStream } = require('node:fs');
const { test } = require('node:test');
const { Sequelize, QueryTypes } = require('sequelize');
const { injectReplacements } = require('sequelize/lib/utils/sql');
const dist = process.env.PGLITE_DIST || path.dirname(require.resolve('@electric-sql/pglite'));
const { PGlite } = require(path.join(dist, 'index.cjs'));
const { dialect } = new Sequelize('postgres://localhost/backup_fixture');

test('outlet archives round-trip through storage, verified Drive bytes and signed email downloads', async t => {
    const runtime = await fs.mkdtemp(path.join(os.tmpdir(), 'lynx-backup-test-'));
    process.env.FAMALTH_SERVER_DATA_DIR = runtime;
    const pg = new PGlite();
    t.after(async () => {
        await pg.close();
        delete process.env.FAMALTH_SERVER_DATA_DIR;
        // The directory was created for this fixture and contains only synthetic data.
        const resolved = await fs.realpath(runtime);
        if (path.dirname(resolved).toLowerCase() === (await fs.realpath(os.tmpdir())).toLowerCase()) {
            await fs.rm(resolved, { recursive: true, force: true });
        }
    });
    const db = {
        transaction: (options, callback) => pg.transaction(typeof options === 'function' ? options : callback),
        async query(sql, options = {}) {
            const replacements = injectReplacements(sql, dialect, options.replacements);
            const values = Array.isArray(options.bind) ? options.bind : [];
            const statement = options.bind && !Array.isArray(options.bind)
                ? replacements.replace(/\$([a-zA-Z]\w*)/g, (_, key) => {
                    values.push(options.bind[key]);
                    return '$' + values.length;
                })
                : replacements;
            const connection = options.transaction || pg;
            const result = options.bind ? await connection.query(statement, values) : (await connection.exec(statement)).at(-1);
            return options.type === QueryTypes.SELECT ? result.rows : [result.rows, result];
        },
    };
    await pg.exec(`
        CREATE TABLE outlets (id SERIAL PRIMARY KEY, outlet_code TEXT, outlet_name TEXT, contact_email TEXT);
        CREATE TABLE users (id SERIAL PRIMARY KEY, outlet_id INT REFERENCES outlets, username TEXT);
        CREATE TABLE system_settings (id SERIAL PRIMARY KEY, outlet_id INT REFERENCES outlets, label TEXT);
        INSERT INTO outlets(outlet_code,outlet_name,contact_email) VALUES
            ('TEST_A','Outlet A','fixture@example.com'),('TEST_B','Outlet B','second@example.com');
        INSERT INTO system_settings(outlet_id,label) VALUES (1,'original'),(2,'other outlet');
    `);
    const TenantBackup = require('../services/tenantBackup.service');
    // This fixture intentionally has only three application tables.
    const healing = require('../utils/postRestoreHealing');
    t.mock.method(healing, 'runPostRestoreHealing', async () => {});
    const { restoreCompleteOutlet } = require('../services/completeOutletBackup.service');
    const { saveOutletBackupKey } = require('../services/outletBackupKeys');
    const { downloadVerifiedOutletBackup } = require('../modules/restore');
    const BackupManagementController = require('../controllers/backup/backupManagement.controller');
    const StorageQuota = require('../services/storageQuota.service');
    const backupDir = path.join(runtime, 'storage', 'outlets', 'TEST_A', 'backups');
    await fs.mkdir(backupDir, { recursive: true });
    t.mock.method(StorageQuota, 'getTenantStoragePaths', () => ({ backupsDir: backupDir }));
    saveOutletBackupKey('TEST_A', Buffer.alloc(32, 12).toString('base64'));

    const expectedBase = 'http://localhost:3000';
    let stored;
    const originalFetch = global.fetch;
    t.after(() => { global.fetch = originalFetch; });
    global.fetch = async (_, request) => {
        const payload = JSON.parse(request.body);
        const calls = {
            create_folder: () => ({ folderId: 'fixture-folder' }),
            upload_backup: () => {
                stored = { filename: payload.filename, base64: payload.base64 };
                return { fileId: 'fixture-file' };
            },
            download_latest_backup: () => stored,
            clean_old_backups: () => ({}),
        };
        assert.ok(calls[payload.action], payload.action);
        return { ok: true, text: async () => JSON.stringify({ status: 'success', ...calls[payload.action]() }) };
    };
    const generated = await TenantBackup.default.createFambakBackup(db, {
        scope: 'OUTLET', outletId: 1, outletCode: 'TEST_A', saveToDrive: true,
    });
    assert.equal(generated.driveStatus.verified, true);
    const bytes = await fs.readFile(generated.filePath);
    assert.equal(generated.sizeBytes, bytes.length);
    assert.deepEqual(await downloadVerifiedOutletBackup('fixture-folder', 'TEST_A'), bytes);
    await assert.rejects(downloadVerifiedOutletBackup('fixture-folder', 'TEST_B'), /verified outlet/);
    const payload = JSON.parse(TenantBackup.decryptFambakBuffer(bytes));
    assert.deepEqual(payload.tables.system_settings.map(row => row.label), ['original']);
    assert.equal((await TenantBackup.default.inspectBackupManifest(bytes)).totalRecords, 2);
    const enterpriseDir = path.join(runtime, 'enterprise');
    await fs.mkdir(enterpriseDir);
    t.mock.method(StorageQuota, 'getAdminConsoleStoragePaths', () => ({ backupsDir: enterpriseDir }));
    const allOutlets = await TenantBackup.default.createFambakBackup(db, { scope: 'ALL' });
    const allManifest = await TenantBackup.default.inspectBackupManifest(await fs.readFile(allOutlets.filePath));
    assert.equal(allManifest.scope, 'ALL');
    assert.deepEqual(allManifest.outlets.map(outlet => outlet.code).sort(), ['TEST_A', 'TEST_B']);
    assert.equal(allManifest.totalRecords, 4);

    const request = { propertyDb: db, outlet: { id: 1, outlet_code: 'TEST_A' },
        user: { outlet_id: 1, outlet_code: 'TEST_A', role: 'ADMIN' }, headers: {} };
    const response = () => ({
        code: 200,
        setTimeout() { return this; },
        status(code) { this.code = code; return this; },
        setHeader() { return this; },
        json(data) { this.data = data; return this; },
        send(data) { this.data = data; return this; },
    });
    const downloaded = response();
    await BackupManagementController.downloadBackup({ ...request, params: { filename: generated.filename } }, downloaded);
    assert.deepEqual(downloaded.data, bytes);
    const inspected = response();
    await BackupManagementController.inspectBackupManifest({ ...request, body: { base64: bytes.toString('base64') } }, inspected);
    assert.equal(inspected.data.manifest.sourceOutletCode, 'TEST_A');
    await pg.exec("UPDATE system_settings SET label = 'changed manually' WHERE outlet_id = 1");
    const manual = response();
    await BackupManagementController.restoreFambakBackup({
        ...request, body: { base64: bytes.toString('base64'), scope: 'OUTLET' },
    }, manual);
    assert.equal(manual.code, 200, manual.data.message);
    assert.equal(manual.data.data.totalRecordsRestored, 1);
    const [manuallyRestored] = await db.query('SELECT label FROM system_settings WHERE outlet_id = 1', { type: QueryTypes.SELECT });
    assert.equal(manuallyRestored.label, 'original');

    const email = require('../services/email.service');
    t.mock.method(email, 'sendMail', async options => {
        assert.equal(options.to, 'fixture@example.com');
        return true;
    });
    const emailed = response();
    await BackupManagementController.emailBackupLink({
        ...request, body: { filename: generated.filename, recipientEmail: 'fixture@example.com' },
    }, emailed);
    assert.equal(emailed.data.emailSent, true);
    const token = new URL(emailed.data.downloadUrl, expectedBase).searchParams.get('token');
    const chunks = [];
    const linkedResponse = Object.assign(new Writable({
        write(chunk, _encoding, callback) { chunks.push(chunk); callback(); },
    }), response());
    await BackupManagementController.downloadViaEmailToken({ ...request, query: { token } }, linkedResponse);
    await finished(linkedResponse);
    assert.deepEqual(Buffer.concat(chunks), bytes);
    await fs.appendFile(generated.filePath, 'modified');
    const altered = response();
    await BackupManagementController.downloadViaEmailToken({ ...request, query: { token } }, altered);
    assert.equal(altered.code, 404);

    const owner = { ...request, user: { role: 'SUPER_ADMIN', is_control_plane: true }, params: { outletId: '1' },
        body: {}, setTimeout() {} };
    const exported = response();
    await BackupManagementController.exportCompleteOutlet(owner, exported);
    assert.equal(exported.code, 200, exported.data.message);
    const complete = await fs.readFile(path.join(backupDir, exported.data.data.filename));
    const manifest = await TenantBackup.default.inspectBackupManifest(complete);
    assert.equal(manifest.totalRecords, 2);
    assert.equal(manifest.outlets[0].code, 'TEST_A');
    await pg.exec("UPDATE system_settings SET label = 'changed' WHERE outlet_id = 1");
    const upload = (file, id) => Object.assign(Readable.from([file]), {
        ...owner, is: () => true, params: { outletId: String(id) }, query: { confirm: 'true' },
    });
    const restored = response();
    await BackupManagementController.restoreCompleteOutlet(upload(complete, 1), restored);
    assert.equal(restored.code, 200, restored.data.message);
    assert.equal(restored.data.data.totalRecordsRestored, 2);
    const rows = await db.query('SELECT label FROM system_settings ORDER BY id', { type: QueryTypes.SELECT });
    assert.deepEqual(rows.map(row => row.label), ['original', 'other outlet']);
    const { snapshot } = JSON.parse(TenantBackup.decryptFambakBuffer(complete));
    await assert.rejects(restoreCompleteOutlet(db, 2, 'TEST_B', snapshot), /does not match/);

    const denied = response();
    await BackupManagementController.createSystemBackup(request, denied);
    assert.equal(denied.code, 403);

    // Check the actual full-system ZIP preflight without requiring native pg_restore.
    const systemZip = path.join(runtime, 'system.zip');
    const zip = archiver('zip', { store: true });
    const file = createWriteStream(systemZip);
    zip.pipe(file);
    zip.append(JSON.stringify({
        format: 'FAMALTH_ENTERPRISE_SYSTEM_BACKUP_V2', created_at: new Date().toISOString(),
        database_sha256: '0'.repeat(64), includes_uploads: false,
        tables: [{ schema: 'public', table: 'outlets', rows: '2' }],
    }), { name: 'manifest.json' });
    zip.append('incorrect contents', { name: 'database.dump' });
    await Promise.all([zip.finalize(), finished(file)]);
    const { restoreCompleteBackup } = require('../services/enterpriseBackup.service');
    await assert.rejects(restoreCompleteBackup(db, systemZip, runtime), /checksum does not match/);

    await pg.exec(`
        CREATE TABLE floors (id SERIAL PRIMARY KEY, outlet_id INT REFERENCES outlets, name TEXT);
        CREATE TABLE restaurant_tables (
          id SERIAL PRIMARY KEY, outlet_id INT REFERENCES outlets,
          floor_id INT REFERENCES floors ON DELETE SET NULL, table_name TEXT
        );
        CREATE TABLE sales_headers (
          id SERIAL PRIMARY KEY, outlet_id INT REFERENCES outlets,
          sale_no TEXT, loyalty_points_earned INTEGER, payment_mode TEXT DEFAULT 'CASH',
          original_sale_id INT REFERENCES sales_headers,
          previous_sale_id INT REFERENCES sales_headers,
          replaced_by_sale_id INT REFERENCES sales_headers
        );
        CREATE TABLE customers (
          id SERIAL PRIMARY KEY, outlet_id INT REFERENCES outlets, customer_phone TEXT, customer_name TEXT
        );
        CREATE UNIQUE INDEX idx_customers_outlet_phone ON customers(outlet_id, customer_phone)
          WHERE customer_phone IS NOT NULL AND customer_phone <> '';
        INSERT INTO customers VALUES (31, 1, '5550001', 'Archived customer');
        INSERT INTO sales_headers(outlet_id, sale_no, loyalty_points_earned, payment_mode)
        VALUES (1, 'LEGACY-NULL', NULL, NULL), (1, 'EARNED', 18, 'CARD');
        UPDATE sales_headers SET original_sale_id = 1, replaced_by_sale_id = 2 WHERE id = 1;
        UPDATE sales_headers SET original_sale_id = 1, previous_sale_id = 1 WHERE id = 2;
        INSERT INTO floors VALUES (10, 1, 'Main Floor'), (11, 1, 'Terrace');
        INSERT INTO restaurant_tables VALUES (12, 1, 10, 'Table A'), (13, 1, 11, 'Outside');
    `);
    const restaurantBackup = await TenantBackup.default.createFambakBackup(db, {
        scope: 'OUTLET', outletId: 1, outletCode: 'TEST_A',
    });
    const restaurantArchive = await fs.readFile(restaurantBackup.filePath);
    await pg.exec(`
        DELETE FROM restaurant_tables WHERE outlet_id = 1;
        DELETE FROM floors WHERE outlet_id = 1;
        DELETE FROM sales_headers WHERE outlet_id = 1;
        ALTER TABLE sales_headers ALTER COLUMN loyalty_points_earned SET DEFAULT 0,
            ALTER COLUMN loyalty_points_earned SET NOT NULL;
        INSERT INTO floors VALUES (10, 2, 'Other outlet'), (11, 2, 'Other terrace'), (24, 1, 'Main Floor');
        DELETE FROM customers WHERE outlet_id = 1;
        INSERT INTO customers VALUES (41, 1, '5550001', 'Existing customer'), (42, 2, '5550001', 'Other outlet customer');
    `);
    const restaurantRestore = response();
    await BackupManagementController.restoreFambakBackup({
        ...request, body: { base64: restaurantArchive.toString('base64'), scope: 'OUTLET' },
    }, restaurantRestore);
    assert.equal(restaurantRestore.code, 200, restaurantRestore.data.message);
    const customers = await db.query('SELECT id, outlet_id, customer_name FROM customers ORDER BY id',
        { type: QueryTypes.SELECT });
    assert.deepEqual(customers, [
        { id: 41, outlet_id: 1, customer_name: 'Archived customer' },
        { id: 42, outlet_id: 2, customer_name: 'Other outlet customer' },
    ]);
    const restoredTables = await db.query(`
        SELECT t.table_name, f.id, f.name, f.outlet_id FROM restaurant_tables t
        JOIN floors f ON f.id = t.floor_id WHERE t.outlet_id = 1 ORDER BY t.table_name
    `, { type: QueryTypes.SELECT });
    assert.deepEqual(restoredTables.map(row => [row.table_name, row.name, row.outlet_id]),
        [['Outside', 'Terrace', 1], ['Table A', 'Main Floor', 1]]);
    assert.equal(restoredTables[1].id, 24);
    const [foreignFloor] = await db.query('SELECT outlet_id, name FROM floors WHERE id = 10', { type: QueryTypes.SELECT });
    assert.deepEqual(foreignFloor, { outlet_id: 2, name: 'Other outlet' });
    const restoredSales = await db.query(`
        SELECT sale_no, loyalty_points_earned, payment_mode FROM sales_headers WHERE outlet_id = 1 ORDER BY id
    `, { type: QueryTypes.SELECT });
    assert.deepEqual(restoredSales, [
        { sale_no: 'LEGACY-NULL', loyalty_points_earned: 0, payment_mode: null },
        { sale_no: 'EARNED', loyalty_points_earned: 18, payment_mode: 'CARD' },
    ]);
    const revisions = await db.query(`
        SELECT original_sale_id, previous_sale_id, replaced_by_sale_id
        FROM sales_headers WHERE outlet_id = 1 ORDER BY id
    `, { type: QueryTypes.SELECT });
    assert.deepEqual(revisions, [
        { original_sale_id: 1, previous_sale_id: null, replaced_by_sale_id: 2 },
        { original_sale_id: 1, previous_sale_id: 1, replaced_by_sale_id: null },
    ]);

    await pg.exec(`
        INSERT INTO sales_headers(id, outlet_id, sale_no) VALUES (99, 2, 'OTHER-OUTLET');
        UPDATE sales_headers SET replaced_by_sale_id = 99 WHERE id = 1;
    `);
    const invalidBackup = await TenantBackup.default.createFambakBackup(db, {
        scope: 'OUTLET', outletId: 1, outletCode: 'TEST_A',
    });
    await pg.exec('UPDATE sales_headers SET replaced_by_sale_id = 2 WHERE id = 1');
    const invalidArchive = await fs.readFile(invalidBackup.filePath);
    await assert.rejects(TenantBackup.default.restoreFambakBackup(db, invalidArchive, {
        scope: 'OUTLET', targetOutletId: 1, overwriteExisting: true,
    }), /referenced sale is missing from the backup for this outlet/);
    const [originalSale] = await db.query(
        'SELECT replaced_by_sale_id FROM sales_headers WHERE id = 1', { type: QueryTypes.SELECT }
    );
    assert.equal(originalSale.replaced_by_sale_id, 2);

    await pg.exec(`
        CREATE TABLE expense_categories (
          id UUID PRIMARY KEY, outlet_id INT NOT NULL REFERENCES outlets, category_name TEXT NOT NULL
        );
        CREATE UNIQUE INDEX uq_expense_categories_name ON expense_categories(outlet_id, lower(category_name));
        CREATE TABLE expenses (
          id INT PRIMARY KEY, outlet_id INT NOT NULL REFERENCES outlets,
          category_id UUID REFERENCES expense_categories, amount INT NOT NULL
        );
        CREATE TABLE recurring_expenses (
          id INT PRIMARY KEY, outlet_id INT NOT NULL REFERENCES outlets,
          expense_category_id UUID REFERENCES expense_categories
        );
        INSERT INTO expense_categories VALUES
          ('00000000-0000-4000-8000-000000000001', 1, 'Rent'),
          ('00000000-0000-4000-8000-000000000002', 1, 'Utilities');
        INSERT INTO expenses VALUES
          (1, 1, '00000000-0000-4000-8000-000000000001', 200),
          (2, 1, '00000000-0000-4000-8000-000000000002', 70),
          (3, 1, NULL, 5);
        INSERT INTO recurring_expenses VALUES (1, 1, '00000000-0000-4000-8000-000000000002');
    `);
    const expenseBackup = await TenantBackup.default.createFambakBackup(db, {
        scope: 'OUTLET', outletId: 1, outletCode: 'TEST_A',
    });
    const expenseArchive = await fs.readFile(expenseBackup.filePath);
    await pg.exec(`
        DELETE FROM recurring_expenses;
        DELETE FROM expenses;
        DELETE FROM expense_categories;
        INSERT INTO expense_categories VALUES
          ('00000000-0000-4000-8000-000000000003', 1, 'RENT'),
          ('00000000-0000-4000-8000-000000000002', 2, 'Outlet B supplies');
    `);
    const restoreExpenses = () => TenantBackup.default.restoreFambakBackup(db, expenseArchive, {
        scope: 'OUTLET', targetOutletId: 1, overwriteExisting: true,
    });
    assert.deepEqual((await restoreExpenses()).warnings, []);
    await restoreExpenses();
    const [expenseRows] = await db.query(`
        SELECT e.amount, c.category_name, c.outlet_id, c.id AS category_id
        FROM expenses e LEFT JOIN expense_categories c ON c.id = e.category_id ORDER BY e.id
    `);
    assert.deepEqual(expenseRows.map(({ amount, category_name, outlet_id }) => [amount, category_name, outlet_id]),
        [[200, 'Rent', 1], [70, 'Utilities', 1], [5, null, null]]);
    assert.equal(expenseRows[0].category_id, '00000000-0000-4000-8000-000000000003');
    assert.notEqual(expenseRows[1].category_id, '00000000-0000-4000-8000-000000000002');
    const [recurring] = await db.query('SELECT expense_category_id FROM recurring_expenses', { type: QueryTypes.SELECT });
    assert.equal(recurring.expense_category_id, expenseRows[1].category_id);
    const [otherCategory] = await db.query('SELECT category_name FROM expense_categories WHERE outlet_id = 2',
        { type: QueryTypes.SELECT });
    assert.equal(otherCategory.category_name, 'Outlet B supplies');

    const enterpriseExpenseBackup = await TenantBackup.default.createFambakBackup(db, { scope: 'ALL' });
    await pg.exec('DELETE FROM recurring_expenses; DELETE FROM expenses; DELETE FROM expense_categories WHERE outlet_id = 1');
    await TenantBackup.default.restoreFambakBackup(db, await fs.readFile(enterpriseExpenseBackup.filePath), { scope: 'ALL' });
    const [enterpriseRows] = await db.query('SELECT id, category_id, amount FROM expenses ORDER BY id');
    assert.deepEqual(enterpriseRows.map(row => [row.category_id, row.amount]),
        expenseRows.map(row => [row.category_id, row.amount]));

    const otherOutletCategoryId = '00000000-0000-4000-8000-000000000002';
    await pg.query('UPDATE expenses SET category_id = $1 WHERE id = 1', [otherOutletCategoryId]);
    await pg.query('UPDATE recurring_expenses SET expense_category_id = $1 WHERE id = 1', [otherOutletCategoryId]);
    const incompleteBackup = await TenantBackup.default.createFambakBackup(db, {
        scope: 'OUTLET', outletId: 1, outletCode: 'TEST_A',
    });
    const incompleteArchive = await fs.readFile(incompleteBackup.filePath);
    const recovery = response();
    await BackupManagementController.restoreFambakBackup({
        ...request, body: { base64: incompleteArchive.toString('base64'), scope: 'OUTLET', overwriteExisting: true },
    }, recovery);
    assert.equal(recovery.code, 200, recovery.data.message);
    assert.match(recovery.data.message, /Restored 2 expense record/);
    const [recoveredExpense] = await db.query('SELECT outlet_id, amount, category_id FROM expenses WHERE id = 1',
        { type: QueryTypes.SELECT });
    assert.deepEqual(recoveredExpense, { outlet_id: 1, amount: 200, category_id: null });
    const [recoveredRecurring] = await db.query('SELECT outlet_id, expense_category_id FROM recurring_expenses WHERE id = 1',
        { type: QueryTypes.SELECT });
    assert.deepEqual(recoveredRecurring, { outlet_id: 1, expense_category_id: null });
    const [unchangedCategory] = await db.query('SELECT category_name FROM expense_categories WHERE outlet_id = 2',
        { type: QueryTypes.SELECT });
    assert.deepEqual(unchangedCategory, otherCategory);
});
