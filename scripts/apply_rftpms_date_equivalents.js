'use strict';
// Applies the 10/12/2026 RFTPMS catalog changes to this server's app PostgreSQL (never SQL Server):
//  - T_PostalLicense: a date filter on LicenseDate or DocumentDate also checks the other one.
//  - T_TelecomNotice: shown as "Thông báo viễn thông" (the old name stays an alias).
// Backs up both tables first. Safe to run again. Usage: node scripts/apply_rftpms_date_equivalents.js [dbSourceId] [--dry-run]
const fs = require('node:fs');
const path = require('node:path');
process.chdir(path.join(__dirname, '..'));
const store = require('../src/backend/storage');

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const wantedSource = args.find(arg => !arg.startsWith('--')) || null;

(async () => {
  store.loadEnvironment?.();
  await store.bootstrapStorage?.();
  await store.run(async () => {
    const dictionary = require('../src/backend/services/dictionary_service');
    const matches = name => dictionary.tablesStore.filter(table => table.tableName === name && (!wantedSource || table.dbSourceId === wantedSource));
    const postals = matches('T_PostalLicense');
    if (postals.length !== 1) throw new Error(`Cần đúng 1 bảng T_PostalLicense, tìm thấy ${postals.length}. Hãy truyền dbSourceId: ${[...new Set(postals.map(t => t.dbSourceId))].join(', ')}`);
    const source = postals[0].dbSourceId;
    const postal = postals[0];
    const notice = dictionary.tablesStore.find(table => table.tableName === 'T_TelecomNotice' && table.dbSourceId === source);
    if (!postal.semanticModel || !notice?.semanticModel) throw new Error('T_PostalLicense hoặc T_TelecomNotice chưa có cấu hình nghiệp vụ.');

    const postalModel = structuredClone(postal.semanticModel);
    postalModel.dateEquivalents = [{ column: 'LicenseDate', alsoColumns: ['DocumentDate'], label: 'Ngày cấp giấy phép hoặc ngày văn bản xác nhận' }];
    const noticeModel = structuredClone(notice.semanticModel);
    noticeModel.entity = 'Thông báo viễn thông';
    noticeModel.aliases = [...new Set(['thông báo viễn thông', 'thông báo dịch vụ viễn thông', 'thông báo cung cấp dịch vụ viễn thông', ...(noticeModel.aliases || [])])].slice(0, 30);

    console.log(`Nguồn: ${source}`);
    if (dryRun) { console.log('--dry-run: không ghi.', JSON.stringify({ postal: postalModel.dateEquivalents, notice: noticeModel.entity })); return; }
    const file = path.join('data', 'backup', `rftpms_date_equivalents_before_${new Date().toISOString().replace(/:/g, '-')}.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify([postal, notice], null, 1));
    console.log(`Đã sao lưu: ${file}`);
    await dictionary.saveTableConfiguration({ tableId: postal.tableId, tableName: postal.tableName, table: { semanticModel: postalModel } });
    await dictionary.saveTableConfiguration({ tableId: notice.tableId, tableName: notice.tableName, table: { semanticModel: noticeModel } });
    console.log('Đã cập nhật T_PostalLicense (ngày tương đương) và T_TelecomNotice ("Thông báo viễn thông").');
  });
  process.exit(0);
})().catch(error => { console.error('Lỗi:', error.message); process.exit(1); });
