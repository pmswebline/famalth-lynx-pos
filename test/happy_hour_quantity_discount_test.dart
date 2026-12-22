import 'package:flutter_test/flutter_test.dart';
import 'package:retailpos/core/billing/happy_hour_quantity_discount.dart';
import 'package:retailpos/core/billing/pos_billing_engine.dart';
import 'package:retailpos/models/inventory/sale_item_model.dart';

void main() {
  final monday = DateTime(2026, 12, 21, 13);
  final rule = {
    'is_active': true,
    'parent_item_id': 1,
    'start_time': '12:00',
    'end_time': '15:00',
    'days_of_week': 'Mon',
    'discount_tiers': [
      {'min_qty': 2, 'discount_amount': 40},
      {'min_qty': 3, 'discount_amount': 60},
      {'min_qty': 5, 'discount_amount': 100},
    ],
  };

  SaleItem item(double qty,
          {int id = 1, int? batch, bool advanceFree = false}) =>
      SaleItem(
        itemId: id,
        grnItemId: batch,
        itemCode: 'ATTA',
        itemName: 'Atta',
        barcode: '100001',
        unit: 'BAG',
        qty: qty,
        rate: 400,
        isAdvanceFree: advanceFree,
      );

  InvoiceComputation compute(List<SaleItem> items, DateTime now,
      [List<Map<String, dynamic>>? rules]) {
    return PosBillingEngine.compute(
      items: items,
      taxMode: 'EXCLUSIVE',
      schemeDiscountAmount: 0,
      manualDiscountAmount: 0,
      charges: [],
      happyHourDiscounts: happyHourQuantityDiscounts(
        items: items,
        rules: rules ?? [rule],
        now: now,
        decimals: 2,
      ),
    );
  }

  test('only the highest qualifying tier applies without a customer', () {
    for (final (qty, discount) in [
      (1, 0),
      (2, 40),
      (3, 60),
      (4, 60),
      (5, 100),
      (6, 100)
    ]) {
      final invoice = compute([item(qty.toDouble())], monday);
      expect(invoice.totalDiscount, discount);
      expect(invoice.netAmount, qty * 400 - discount);
      expect(invoice.items.single.isSchemeFree, isFalse);
    }
  });

  test('existing Buy and Get Free lines stay free in the same checkout', () {
    final legacyRule = {
      'is_active': true,
      'parent_item_id': 2,
      'buy_qty': '2',
      'free_qty': '1',
      'discount_tiers': [],
    };
    final paid = item(2, id: 2);
    final gift = item(1, id: 2).copyWith(
      isSchemeFree: true,
      appliedHappyHourId: 9,
      schemeApplicable: false,
      discountApplicable: false,
    );

    final legacyInvoice = compute([paid, gift], monday, [legacyRule]);
    expect(legacyInvoice.netAmount, 800);
    expect(legacyInvoice.items.last.lineTotal, 0);
    expect(legacyInvoice.items.last.appliedHappyHourId, 9);

    final mixedInvoice =
        compute([paid, gift, item(2)], monday, [legacyRule, rule]);
    expect(mixedInvoice.netAmount, 1560);
    expect(mixedInvoice.items.map((line) => line.happyHourDiscountAmount),
        [0, 0, 40]);
    expect(mixedInvoice.items[1].isSchemeFree, isTrue);
  });

  test('combines batches without counting a different product or prepaid units',
      () {
    final invoice = compute([
      item(1, batch: 11),
      item(2, batch: 12),
      item(3, id: 2),
      item(2, advanceFree: true),
    ], monday);
    expect(invoice.items.map((line) => line.happyHourDiscountAmount),
        [20, 40, 0, 0]);
  });

  test('a reopened draft replaces the previous tier as qty or time changes',
      () {
    final saved = compute([item(5)], monday).items.single;
    final reopened = SaleItem.fromJson(saved.toJson()).copyWith(qty: 2);
    expect(compute([reopened], monday).netAmount, 760);
    expect(compute([reopened], monday.copyWith(hour: 16)).netAmount, 800);
    expect(compute([reopened], monday.copyWith(day: 22)).netAmount, 800);
  });

  test('overnight discounts follow the day the promotion started', () {
    final overnight = {...rule, 'start_time': '22:00', 'end_time': '02:00'};
    expect(
        compute([item(2)], monday.copyWith(day: 22, hour: 1), [overnight])
            .netAmount,
        760);
    expect(
        compute([item(2)], monday.copyWith(day: 22, hour: 3), [overnight])
            .netAmount,
        800);
  });
}
