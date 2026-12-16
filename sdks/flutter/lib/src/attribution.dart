enum AttributionOutcome {
  /// A network or link identified the install.
  attributed,

  /// Every source that could have claimed it said no.
  organic,

  /// At least one source could not answer. Not the same as organic.
  unknown,
}

class Attribution {
  Attribution._(this.outcome, this.receipt);

  static Attribution? fromReceipt(Map<String, Object?> receipt) {
    final outcome = AttributionOutcome.values.asNameMap()[receipt['outcome']];
    return outcome == null ? null : Attribution._(outcome, receipt);
  }

  final AttributionOutcome outcome;

  /// Everything the server considered, and why it decided as it did.
  final Map<String, Object?> receipt;

  String? get source => _winner('source');
  String? get campaignId => _winner('campaign_id');
  String? get campaign => _winner('campaign');

  String? _winner(String field) {
    final winner = receipt['winner'];
    return winner is Map ? winner[field] as String? : null;
  }

  @override
  String toString() => 'Attribution(${outcome.name}, source: $source, campaign: ${campaign ?? campaignId})';
}
