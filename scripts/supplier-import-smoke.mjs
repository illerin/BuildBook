import assert from 'node:assert/strict';
import { DEFAULT_STATE, categoryLabel } from '../src/data.js';
import { suggestCategoryId } from '../src/categoryHelpers.js';
import {
  createSupplierRowsFromText,
  createImportItemsFromRows,
  parseCsv,
  parseImportQuantity,
  pickColumn,
  productUrlKey,
} from '../src/supplierImport.js';

const rows = parseCsv('Description,Qty Ordered,Product URL\n"Motor, NEMA 17","2 pcs",https://example.test/motor\n"Sensor ""A""",1,\n');
assert.deepEqual(rows[0], ['Description', 'Qty Ordered', 'Product URL']);
assert.deepEqual(rows[1], ['Motor, NEMA 17', '2 pcs', 'https://example.test/motor']);
assert.deepEqual(rows[2], ['Sensor "A"', '1', '']);

const quantityColumn = pickColumn(rows[0], ['quantity', 'qty', 'orderquantity', 'orderedquantity', 'qtyordered', 'itemquantity']);
assert.equal(quantityColumn, 1);
assert.equal(parseImportQuantity(rows[1][quantityColumn]), 2);
assert.equal(parseImportQuantity('1,250 units'), 1250);
assert.equal(parseImportQuantity(''), 1);

const supplierRows = createSupplierRowsFromText(`
  296-6501-1-ND 2 EA NE555P Timer IC
  Manufacturer Texas Instruments
  296-6501-1-ND Duplicate line should be ignored
  732-4989-ND 10 EA Terminal Block
`);
assert.deepEqual(supplierRows[0], ['sku', 'description']);
assert.equal(supplierRows.length, 3);
assert.equal(supplierRows[1][0], '296-6501-1-ND');
assert.match(supplierRows[1][1], /NE555P Timer IC/);
assert.equal(supplierRows[2][0], '732-4989-ND');

const motorCategoryId = suggestCategoryId('DRV8833 motor driver module', DEFAULT_STATE.categories);
assert.equal(categoryLabel(DEFAULT_STATE.categories, motorCategoryId), 'Motors & Motion');

const customCategories = [
  { id: 'cat-unassigned', name: 'Unassigned', parentId: null, sortOrder: 0 },
  { id: 'custom-modules', name: 'Modules', parentId: null, sortOrder: 1 },
  { id: 'custom-motors', name: 'Motors & Motion', parentId: null, sortOrder: 2 },
];
assert.equal(suggestCategoryId('N20 gearmotor module', customCategories), 'custom-motors');

const renamedDefaultCategories = [
  { id: 'cat-unassigned', name: 'Unassigned', parentId: null, sortOrder: 0 },
  { id: 'cat-web-5', name: 'Modules', parentId: null, sortOrder: 1 },
  { id: 'live-motors', name: 'Motors & Motion', parentId: null, sortOrder: 2 },
];
assert.equal(suggestCategoryId('servo motor controller module', renamedDefaultCategories), 'live-motors');

const commonSuggestions = [
  ['ESP32 development board', 'Microcontrollers & Development Boards / ESP32'],
  ['WS2812 addressable LED strip', 'Circuit Board Parts / LEDs / LED Strings'],
  ['NE555 timer IC', "Circuit Board Parts / IC's"],
  ['Schottky diode', 'Circuit Board Parts / Diodes'],
  ['MOSFET breakout module', 'Circuit Board Parts'],
  ['JST connector cable', 'Connectors & Wiring'],
  ['18650 battery holder', 'Power / Battery'],
  ['M3 socket head screw', 'Mechanical & Hardware / Nuts, Bolts & Screws / Screws'],
];
commonSuggestions.forEach(([name, expectedCategory]) => {
  assert.equal(categoryLabel(DEFAULT_STATE.categories, suggestCategoryId(name, DEFAULT_STATE.categories)), expectedCategory);
});

const importItems = createImportItemsFromRows(parseCsv('Description\n"Motor Driver Module"\n'), [], customCategories);
assert.equal(importItems[0].categoryId, 'custom-motors');

// Parts that are already in the library are set to Skip on a later import.
assert.equal(
  productUrlKey('https://www.aliexpress.com/item/1005006123456789.html?spm=a2g0o.order_list&algo_pvid=x'),
  productUrlKey('https://aliexpress.us/item/1005006123456789.html'),
);
assert.notEqual(productUrlKey('https://shop.test/p?id=1'), productUrlKey('https://shop.test/p?id=2'));
assert.equal(productUrlKey('https://shop.test/p/?utm_source=mail&id=1'), productUrlKey('https://shop.test/p?id=1'));

const libraryParts = [
  { id: 'part-url', name: 'ESP32 Dev Board', productUrl: 'https://www.aliexpress.com/item/1005006123456789.html', notes: '' },
  { id: 'part-sku', name: 'Timer IC', productUrl: '', notes: 'Imported SKU: 296-6501-1-ND' },
  { id: 'part-name', name: 'Terminal Block', productUrl: '', notes: '' },
  { id: 'part-history', name: 'Renamed Regulator', productUrl: '', notes: '' },
];
const earlierBatches = [{
  items: [
    { status: 'imported', sku: 'LM7805-ND', productUrl: '', createdPartId: 'part-history' },
    { status: 'imported', sku: 'GONE-ND', productUrl: '', createdPartId: 'part-deleted' },
    { status: 'skipped', sku: 'SKIPPED-ND', productUrl: '', createdPartId: '' },
  ],
}];
const repeatItems = createImportItemsFromRows(parseCsv([
  'Description,SKU,Product URL',
  'ESP32 board reorder,,https://aliexpress.us/item/1005006123456789.html?spm=other',
  'NE555 timer,296-6501-1-nd,',
  'terminal block,,',
  '5V regulator,LM7805-ND,',
  'Deleted part,GONE-ND,',
  'Previously skipped,SKIPPED-ND,',
  'Terminal Block 5mm,,',
  'Brand new sensor,,https://shop.test/sensor',
].join('\n')), libraryParts, customCategories, earlierBatches);
assert.deepEqual(
  repeatItems.map((item) => [item.action, item.alreadyImported, item.matchId]),
  [
    ['skip', true, 'part-url'],
    ['skip', true, 'part-sku'],
    ['skip', true, 'part-name'],
    ['skip', true, 'part-history'],
    ['create', false, ''],
    ['create', false, ''],
    ['merge', false, 'part-name'],
    ['create', false, ''],
  ],
);

console.log('Supplier import smoke check passed.');
