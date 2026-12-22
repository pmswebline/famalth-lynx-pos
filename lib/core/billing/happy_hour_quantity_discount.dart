import 'dart:math' as math;

import '../../models/inventory/sale_item_model.dart';

Map<int, double> happyHourQuantityDiscounts({
  required List<SaleItem> items,
  required Iterable<dynamic> rules,
  required DateTime now,
  required int decimals,
}) {
  final eligibleLines = <int, List<int>>{};
  for (final (index, item) in items.indexed) {
    if (item.qty > 0 &&
        item.amount > 0 &&
        item.schemeApplicable &&
        !item.isSchemeFree &&
        !item.isAdvanceFree) {
      eligibleLines.putIfAbsent(item.itemId, () => []).add(index);
    }
  }

  final bestTiers = <int, (double, double)>{};
  for (final rule in rules.whereType<Map>()) {
    final tiers = rule['discount_tiers'];
    if (tiers is! List ||
        tiers.isEmpty ||
        rule['is_active'] != true ||
        !_isScheduled(rule, now)) continue;
    final itemId = int.tryParse('${rule['parent_item_id']}');
    final lines = eligibleLines[itemId];
    if (itemId == null || lines == null) continue;
    final qty = lines.fold(0.0, (sum, index) => sum + items[index].qty);
    for (final tier in tiers.whereType<Map>()) {
      final minimum = double.tryParse('${tier['min_qty']}');
      final discount = double.tryParse('${tier['discount_amount']}');
      if (minimum == null ||
          !minimum.isFinite ||
          minimum <= 0 ||
          minimum > qty + 1e-9 ||
          discount == null ||
          !discount.isFinite ||
          discount <= 0) continue;
      final best = bestTiers[itemId];
      if (best == null ||
          minimum > best.$1 ||
          (minimum == best.$1 && discount > best.$2)) {
        bestTiers[itemId] = (minimum, discount);
      }
    }
  }

  final result = <int, double>{};
  final scale = math.pow(10, decimals);
  for (final MapEntry(key: itemId, value: tier) in bestTiers.entries) {
    final lines = eligibleLines[itemId]!;
    final gross = lines.fold(0.0, (sum, index) => sum + items[index].amount);
    final discountUnits =
        math.min((math.min(tier.$2, gross) * scale).round(), (gross * scale).floor());
    var runningGross = 0.0;
    var allocatedUnits = 0;
    for (final index in lines) {
      runningGross += items[index].amount;
      final next = (runningGross / gross * discountUnits).round();
      result[index] = (next - allocatedUnits) / scale;
      allocatedUnits = next;
    }
  }
  return result;
}

bool _isScheduled(Map rule, DateTime now) {
  int? minutes(Object? value) {
    final parts = '$value'.split(':');
    if (parts.length < 2) return null;
    final hours = int.tryParse(parts[0]);
    final minutes = int.tryParse(parts[1]);
    if (hours == null ||
        hours < 0 ||
        hours > 23 ||
        minutes == null ||
        minutes < 0 ||
        minutes > 59) return null;
    return hours * 60 + minutes;
  }

  final start = minutes(rule['start_time']);
  final end = minutes(rule['end_time']);
  if (start == null || end == null) return false;
  final current = now.hour * 60 + now.minute;
  final overnight = end < start;
  if (overnight
      ? current < start && current > end
      : current < start || current > end) return false;
  final days = '${rule['days_of_week'] ?? ''}'.trim().toLowerCase();
  if (days.isEmpty) return true;
  const weekdays = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
  final day = weekdays[
      (now.weekday - (overnight && current <= end ? 2 : 1)) % weekdays.length];
  return days.split(',').any((value) => value.trim() == day);
}
