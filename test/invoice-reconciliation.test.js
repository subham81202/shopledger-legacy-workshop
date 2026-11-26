var assert = require('node:assert/strict');
var test = require('node:test');
var coupons = require('../lib/coupons');
var invoice = require('../lib/invoice');
var pricing = require('../lib/pricing');
var reports = require('../lib/reports');
var store = require('../lib/store');
var orderRouter = require('../routes/orders');

var mixedRateItems = [
  { id: 1, sku: 'RICE', name: 'Rice', hsn: '1006', price: 600, qty: 2 },
  { id: 2, sku: 'GHEE', name: 'Ghee', hsn: '0405', price: 500, qty: 1 },
  { id: 3, sku: 'TEA', name: 'Tea', hsn: '0902', price: 300, qty: 1 }
];

test('checkout caps SAVE10 and apportions the discount before applying each HSN rate', function () {
  assert.deepEqual(pricing.computeTotals(mixedRateItems, 'SAVE10'), {
    subtotal: 2000,
    discount: 150,
    taxable: 1850,
    tax: 160.95,
    cgst: 80.48,
    sgst: 80.47,
    total: 2010.95,
    lines: [
      {
        id: 1, name: 'Rice', hsn: '1006', gstPercent: 5,
        gross: 1200, discount: 90, taxable: 1110, tax: 55.5, net: 1165.5
      },
      {
        id: 2, name: 'Ghee', hsn: '0405', gstPercent: 12,
        gross: 500, discount: 37.5, taxable: 462.5, tax: 55.5, net: 518
      },
      {
        id: 3, name: 'Tea', hsn: '0902', gstPercent: 18,
        gross: 300, discount: 22.5, taxable: 277.5, tax: 49.95, net: 327.45
      }
    ]
  });
});

test('printed invoice shows each HSN rate and GST after the capped SAVE10 discount', function () {
  var html = invoice.render({ items: mixedRateItems, coupon: 'SAVE10', total: 2010.95 });
  var gstCells = Array.from(html.matchAll(/<td class="r">(\d+%)<\/td><td class="r">(₹[\d.]+)<\/td>/g), function (match) {
    return [match[1], match[2]];
  });

  assert.deepEqual(gstCells, [['5%', '₹55.50'], ['12%', '₹55.50'], ['18%', '₹49.95']]);
});

test('invoice and GST reconciliation match the saved mixed-rate order with capped SAVE10', function (t) {
  var db = {
    products: mixedRateItems.map(function (item) {
      return { ...item, stock: 20 };
    }),
    orders: [],
    nextOrderId: 1001
  };
  t.mock.method(store, 'read', function () { return db; });
  var write = t.mock.method(store, 'write', function () {});
  var status;
  var savedOrder;

  orderRouter({
    method: 'POST',
    url: '/orders',
    body: {
      items: mixedRateItems.map(function (item) { return { id: item.id, qty: item.qty }; }),
      coupon: ' save10 '
    }
  }, {
    status: function (code) { status = code; return this; },
    json: function (order) { savedOrder = order; }
  }, function (error) {
    assert.fail(error || 'The order router did not handle POST /orders');
  });

  assert.equal(status, 201);
  assert.equal(write.mock.callCount(), 1);
  assert.deepEqual(write.mock.calls[0].arguments[0].orders, [savedOrder]);
  assert.equal(savedOrder.coupon, 'SAVE10');
  assert.deepEqual(savedOrder.items, mixedRateItems);
  assert.deepEqual(
    [savedOrder.subtotal, savedOrder.discount, savedOrder.tax, savedOrder.total],
    [2000, 150, 160.95, 2010.95]
  );

  assert.deepEqual(invoice.computeInvoiceFigures(savedOrder), {
    subtotal: 2000,
    discount: 150,
    tax: 160.95,
    cgst: 80.48,
    sgst: 80.47,
    total: 2010.95,
    rows: [
      { name: 'Rice', sku: 'RICE', hsn: '1006', qty: 2, price: 600, gstPercent: 5, line: 1200, lineTax: 55.5 },
      { name: 'Ghee', sku: 'GHEE', hsn: '0405', qty: 1, price: 500, gstPercent: 12, line: 500, lineTax: 55.5 },
      { name: 'Tea', sku: 'TEA', hsn: '0902', qty: 1, price: 300, gstPercent: 18, line: 300, lineTax: 49.95 }
    ]
  });

  var html = invoice.render(savedOrder);
  assert.match(html, /CGST \+ SGST \(Total GST\)<\/td><td class="r">₹160\.95/);
  assert.match(html, /Invoice Total<\/td><td class="r">₹2010\.95/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);

  var reconciliation = reports.getGstReconciliation(db);
  assert.equal(reconciliation.totalChecked, 1);
  assert.equal(reconciliation.mismatchCount, 0);
  assert.equal(reconciliation.totalDelta, 0);
  assert.deepEqual(reconciliation.rows[0], {
    orderId: savedOrder.id,
    date: savedOrder.date,
    customer: 'Walk-in',
    coupon: 'SAVE10',
    ledgerSubtotal: 2000,
    ledgerDiscount: 150,
    ledgerTax: 160.95,
    ledgerTotal: 2010.95,
    invoiceDiscount: 150,
    invoiceTax: 160.95,
    invoiceTotal: 2010.95,
    delta: 0,
    matched: true
  });
});

test('invoice applies a flat coupon before calculating GST', function () {
  var items = [mixedRateItems[2]];
  var billed = pricing.computeTotals(items, 'FLAT50');
  var printed = invoice.computeInvoiceFigures({ items: items, coupon: 'FLAT50' });

  assert.deepEqual([billed.discount, billed.tax, billed.total], [50, 45, 295]);
  assert.deepEqual([printed.discount, printed.tax, printed.total], [50, 45, 295]);
});

test('invoice ignores a disabled coupon recorded on an order', function () {
  var items = [{ ...mixedRateItems[2], qty: 4 }];
  assert.equal(coupons.validate('DIWALI20', 1200).valid, false);

  var printed = invoice.computeInvoiceFigures({ items: items, coupon: 'DIWALI20' });
  assert.deepEqual([printed.tax, printed.discount, printed.total], [216, 0, 1416]);
});

test('invoice accepts explicit GST rates as percentages or decimals, including zero', function () {
  var items = [5, 0.05, 0].map(function (rate, index) {
    return { id: index + 1, name: 'Test item', price: 200, qty: 1, gstRate: rate };
  });
  var billed = pricing.computeTotals(items);
  var printed = invoice.computeInvoiceFigures({ items: items });

  assert.deepEqual(billed.lines.map(function (line) { return line.tax; }), [10, 10, 0]);
  assert.deepEqual(printed.rows.map(function (row) { return row.lineTax; }), [10, 10, 0]);
  assert.deepEqual(printed.rows.map(function (row) { return row.gstPercent; }), [5, 5, 0]);
});

test('invoice sums rounded line GST and splits it the same way as checkout', function () {
  var items = [
    { id: 1, name: 'First item', hsn: '0902', price: 0.03, qty: 1 },
    { id: 2, name: 'Second item', hsn: '0902', price: 0.03, qty: 1 }
  ];
  var billed = pricing.computeTotals(items);
  var printed = invoice.computeInvoiceFigures({ items: items });

  assert.deepEqual(printed.rows.map(function (row) { return row.lineTax; }), [0.01, 0.01]);
  assert.deepEqual([billed.tax, billed.cgst, billed.sgst, billed.total], [0.02, 0.01, 0.01, 0.08]);
  assert.deepEqual([printed.tax, printed.cgst, printed.sgst, printed.total], [0.02, 0.01, 0.01, 0.08]);
});

test('CURRENT BEHAVIOUR [reconciliation flags a GST-only mismatch with zero total delta and no invoice warning]', function () {
  var order = {
    id: 1001,
    status: 'completed',
    items: [mixedRateItems[2]],
    subtotal: 300,
    discount: 0,
    tax: 53.99,
    total: 354
  };
  var db = {
    orders: [
      order,
      { ...order, id: 1002, tax: 54 },
      { ...order, id: 1003, status: 'cancelled', total: 300 }
    ]
  };

  var reconciliation = reports.getGstReconciliation(db);
  assert.equal(reconciliation.totalChecked, 2);
  assert.equal(reconciliation.mismatchCount, 1);
  assert.equal(reconciliation.totalDelta, 0);
  assert.deepEqual(reconciliation.rows.map(function (row) {
    return { id: row.orderId, matched: row.matched, delta: row.delta };
  }), [
    { id: 1001, matched: false, delta: 0 },
    { id: 1002, matched: true, delta: 0 }
  ]);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});
